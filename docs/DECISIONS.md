# Decisions

Choices made while building from [PLAN.md](PLAN.md), where the plan was silent or left options
open. Newest milestone last. Each entry: what was chosen and why.

## Milestone 1: scaffold, config, protocol

1. **Toolchain.** TypeScript 6.0 (not yet 7), pnpm 10, Biome 2 and Vitest 5, with Biome set to
   2 spaces, single quotes, no semicolons and width 100. No Turbo: the build is
   `pnpm -r run build` and takes seconds.
2. **Sources are the dev entry point.** Tests and typecheck resolve `@fleetmind/*` to `src`
   (Vitest alias, `paths` in `tsconfig.json`); `tsc` per package emits `dist` for running. No build
   step is needed to run the tests.
3. **Biome checks code and JSON only.** Markdown and YAML are excluded so the formatter never
   rewrites `docs/PLAN.md`.
4. **Config is strict.** Unknown keys are errors, so a typo cannot silently disable a setting.
   Environment overrides are `FLEETMIND_<SECTION>_<KEY>` with camelCase split into words
   (`conductor.publicUrl` is `FLEETMIND_CONDUCTOR_PUBLIC_URL`).
5. **Two key pairs per node.** Ed25519 for identity and signatures, X25519 for sealed boxes
   (credentials, secrets, artifact transfer keys). Node `crypto` cannot convert one into the other,
   and two keys is simpler than curve arithmetic.
6. **Handshake order: the node speaks first.** PLAN 5.3 has the conductor send its nonce first. Here
   the node sends `hello` (nonce, ephemeral key), the conductor answers with a signature over both
   nonces and both ephemeral keys, and the node replies with its own. The conductor's signature then
   covers a value the node just chose, so an old conductor message cannot be replayed to a node.
   Same properties otherwise: mutual signatures, X25519 session key, AES-256-GCM on top of TLS.
7. **Frame counters must advance by exactly one.** PLAN asks for a monotonic counter. Requiring
   `last + 1` also catches dropped and reordered frames, not only replays. Any violation ends the
   session; the node reconnects with fresh keys and state is reconciled.
8. **Enrolment proof without sending the secret.** The 128-bit secret in the code seeds an Ed25519
   key. The node signs its new public keys with it; the conductor stores only the hash of the proof
   public key (`enrolments.code_hash`). A leaked database row cannot enrol a node, and the secret
   never crosses the wire.
9. **Instructions are signed as the exact JSON text sent.** No canonical JSON: the node verifies
   the signature over the received string, then parses it. Unknown operations fail schema
   validation, which is how the fixed capability set of PLAN 5.10 is enforced.
10. **A scope outside the node policy is refused, not trimmed.** PLAN 5 says the effective scope is
    an intersection. Silently dropping a requested secret or path would make jobs fail in confusing
    ways, so the request is refused with the rule that failed (PLAN 5.4: "tell the operator
    exactly which rule failed").
11. **`residency.credentialsLeaveNode: false` means node-login only.** A node with that setting
    refuses any credential delivered by the conductor (`credential_residency`), which is what
    "vault-token refused" in the PLAN example needs. Nothing ever pulls a credential off a node.
12. **Paths in policies are absolute or `~`-rooted.** The conductor compares them as normalized
    strings; the node resolves `~` and symlinks before use. A path that climbs out of its root
    (`~/../etc`) is refused.

## Milestone 2: store, enrolment, transport, node agent

13. **The store is synchronous and all SQL sits in `apps/conductor/src/store.ts`.** That file is
    the repository boundary of PLAN section 3. `better-sqlite3` is synchronous, which keeps each
    multi-step change atomic without locks. A Postgres port reimplements that class and makes its
    callers await; nothing else knows about SQL.
14. **Apps ship as one bundled file each** (`esbuild`): `apps/node/dist/fleetmind-node.mjs` and
    `apps/conductor/dist/fleetmind.mjs`. A node then needs only Node.js and that one file, which
    is what makes the one-line install fast. Library packages are still built with `tsc`. The
    test run bundles both apps once and uses them wherever a test needs a real process.
15. **The conductor identity key is a vault entry**, not a database column or a plain file. The
    vault file is AES-256-GCM per entry with the entry name as associated data. The master key
    comes from an env var, a command (OS keyring, secrets manager) or a key file; with none
    configured, a key file is created in the data directory on first start and a warning says so.
16. **Removing a node keeps its row and frees its label.** The keys are deleted (PLAN 5.3) and
    the label gets a suffix, so history still points at the node and the label can be enrolled
    again.
17. **Instruction counters have a clock floor.** The next counter is the larger of `last + 1`
    and the current time in microseconds, so a conductor database restored from a backup cannot
    reissue counters a node already saw. The node reports its last accepted instruction on every
    connect; a node that is ahead of the store, or disagrees on the hash, is audited as
    `audit.mismatch` (the tamper check of PLAN 5.10).
18. **Key rotation happens inside the live session.** The node creates new keys, signs them
    with the new signing key and keeps both sets until a handshake with the new one succeeds. If
    the conductor never stored the new key, its refusal makes the node fall back. No code is
    needed and no worker is touched.
19. **An answer lost with its session is not retried.** If a session ends while an instruction
    is in flight, the conductor records `node_offline` and learns the truth from the node's
    `state` frame at the next connect. Instructions are never sent twice.
20. **Free memory on macOS comes from `vm_stat`** (free, inactive and speculative pages).
    `os.freemem()` counts only untouched pages there and would make every Mac look full.
21. **Enrolment over plain http is refused unless the host is this machine** or
    `--allow-insecure` is given. The session has its own authentication and encryption, but the
    plan asks for TLS and the default should not weaken it silently.
22. **The "no listening port" check asks the OS.** The test starts the bundled node agent as a
    process and lists its TCP listeners and UDP sockets with `lsof` (or `ss`), and proves the
    check works by running it against a process that does listen.

## Milestone 3: adapter SDK, fake adapter, claude-code adapter

23. **The adapter interface of PLAN 5.8 is unchanged; four data members and one optional method
    were added next to it.** `minFreeMemMB` (placement), `permissions(scope)` (the conductor
    computes provider settings from a scope without starting anything), `attributionControls`
    (PLAN 5.17), `loginCommand(profileDir)` (node-login) and the optional `input()` for a
    message to a running task (PLAN 5.0). `StartSpec` carries the complete environment, so an
    adapter never inherits the node agent's.
24. **One task is one `claude -p` process, with the prompt on standard input.** The flags were
    checked against the installed CLI (2.1): `--output-format stream-json --verbose`,
    `--permission-mode`, `--permission-prompts none`, `--restricted`, `--tools`, `--settings`,
    `--strict-mcp-config`, `--mcp-config`, `--add-dir`, `--session-id` / `--resume`,
    `--append-system-prompt`.
25. **Permission settings travel as `--settings` JSON on the command line, not as a file.**
    PLAN 5.10 says to write them where the worker cannot modify them. A settings file on disk
    would need an OS user or sandbox to protect it; settings on the command line of an already
    started process cannot be edited at all. `--restricted` makes the CLI ignore user, project
    and local settings files, so a worker that writes `.claude/settings.json` changes nothing
    (verified against the real CLI), and `--strict-mcp-config` makes it ignore MCP files found
    in a repository.
26. **Tiers map to CLI modes as follows.** `strict`: `dontAsk`, read-only tools. `edit`:
    `acceptEdits`, file edits in the working directory and the scope's roots, shell commands
    only as explicit `Bash(<command> *)` rules. `bypass`: `bypassPermissions` without
    `--restricted`, and only inside a sandbox the node verified. Below `bypass` the setting
    `permissions.disableBypassPermissionsMode` is on. A scope that names a tool its tier cannot
    have is refused by `permissions()`.
27. **Tests use a scripted agent, not a model.** The prompt holds directives (`!echo`, `!read`,
    `!sh`, `!mcp`, `!crash`, `!limit`, and so on). Two front ends share the interpreter: the
    fake provider (`FakeAdapter`) and a stub of the Claude Code CLI that takes the same flags,
    rejects unknown ones, writes the same stream-json and applies the permission settings it is
    given. No subscription is used anywhere in the test suite.
28. **A usage limit is recognised three ways**: a `rate_limit_event` with status `rejected`
    (its `resetsAt` becomes the reset time), an assistant message with error `rate_limit`, or a
    failed result whose text names a limit. It is reported once per task.
29. **An opt-in test runs the real CLI with no login** (`FLEETMIND_REAL_CLI=1`): a scrubbed
    environment and an empty profile directory, so no model call is made. It proves every flag
    the adapter passes is accepted and that the unauthenticated answer is parsed. It is off by
    default so the suite does not depend on what is installed.

## Milestone 4: scheduler, worker lifecycle, task streaming, lost nodes

30. **A worker is one job.** It ends when its task ends, unless it was spawned with `keep` for
    follow-up tasks; then it lives until it is stopped or its time to live runs out. The node
    enforces the time to live itself, so it holds when the connection is down; the conductor
    has a watchdog for workers whose node never reported the end.
31. **Everything a worker reports is one numbered event stream.** The adapter's events and the
    node's own `ended` event (stopped, failed or expired, with a reason) share a per-worker
    sequence. The conductor acknowledges each event and ignores a sequence number it already
    has; the node keeps what is not acknowledged and sends it again after a reconnect. There are
    no separate task-state or worker-state frames that could be lost with a session.
32. **`lost` can be undone.** When a node goes offline its active workers become `lost`. When it
    reconnects it lists what it still runs: a listed worker is `running` again and its buffered
    events arrive; one that is not listed stays `lost` and its unfinished tasks fail. A worker
    the node runs but the conductor considers over is stopped.
33. **The node localizes permission settings.** It first checks that the settings in the signed
    instruction are exactly what `permissions(scope)` produces, so nothing wider can ride
    along. It then resolves the scope's paths (`~`, symlinks), checks they are still inside a
    policy root, and computes the settings again for the resolved paths. This is needed because
    a worker's `HOME` is a private directory, so `~` would not mean the operator's home.
34. **Where credentials live on a node.** A credential delivered by the conductor is opened
    into memory and handed to the agent process through its environment; its profile directory
    is inside the worker directory and is removed with it. A node-login account has a profile
    directory per (account, adapter) that outlives workers, because the login is in it.
35. **Follow-ups for a busy worker.** If the adapter accepts input for a running task, the
    message goes in there. Otherwise the node interrupts the task and resumes the same session
    with the new instruction; with no session to resume yet, the correction is appended to the
    original prompt.
36. **Limits.** Wall clock (the time to live) always. CPU time per task process through
    `ulimit -t`. Memory through a systemd user scope where the host has one (checked once);
    elsewhere no memory cap is applied. Both are conductor settings (`workers.cpuSeconds`,
    `workers.memoryMB`), off by default.
37. **Cleaning up after a node agent that died.** The shell that starts each agent process
    writes its pid to a file and then becomes the agent. A restarted node agent stops the
    process group named there only when that process started within a few seconds of the
    file's timestamp, which rules out a reused pid, and removes the directories.
38. **Placement answers at once.** It either picks a node and account or refuses with the rule
    that failed for each node. Rules that pass by themselves later (offline, memory, slots, a
    busy or limited account) are marked transient, so a thread or loop may wait for them.
39. **A usage limit pauses the account** until the reset time the provider reported, or five
    minutes when it reported none. The account resumes by itself.

## Milestone 5: policies, vault, approvals, the master, threads, durable chat

40. **How policy, grants and approvals fit together.** The node policy (with the account's own
    limits) is the envelope. Inside it the master spawns workers with no prompt at all. Outside
    it nothing runs: a spawn is refused, and the only way to widen the envelope is a policy
    proposal the operator approves. A *running* worker can get more, inside the envelope, through
    an access request that becomes a grant: one item, one worker, an expiry.
    `requireApprovalFor` lists the kinds of grant that need the operator even when the master
    asks; a kind the operator removed from the list is granted to the master automatically. A
    request made by a worker itself always goes to the operator. Requests for another account
    or node cannot be granted at all.
41. **Approvals.** A chat button carries a one-time id. A press counts only from an operator
    identity, once, before it expires, and only when `approvals.mode` is `chat`. With `cli` the
    operator decides on the conductor host; with `off` access requests are denied and logged
    and policy proposals wait for the CLI. A real button pressed by someone else is audited;
    made-up button data from a stranger leaves no trace, so strangers cannot fill the log.
42. **Risks are computed, not written by whoever proposes.** The approval message lists what the
    change newly allows, derived from the policy before and after.
43. **A pinned account is bound to exactly one node.** A node policy cannot list a pinned account
    that is bound elsewhere; moving it is a separate proposal on the account, whose message says
    that the credential stays where it was created and nothing is copied.
44. **A grant takes effect at the worker's next task.** The agent process cannot be given a new
    environment or new permission settings while it runs, so the conductor sends the worker a
    follow-up saying what was granted, and the node starts a fresh agent process for it in the
    same session.
45. **Secrets reach a worker through its environment, from the node agent's memory.** Each value
    is sealed to the node and bound to the worker and the secret name. Nothing is written to
    disk, so there is nothing to wipe besides the process (PLAN 5.6 allows a tmpfs file or a
    pipe; no file at all is less exposure).
46. **Sandbox.** bubblewrap on Linux and sandbox-exec on macOS, used when a process really
    starts in them (`sandbox: auto`), required when the node config says `required`. A sandboxed
    worker does not see the node's state, other workers, the socket directory or the usual
    credential places of the home directory, and writes only to its own directories and its
    scope's roots. Without a sandbox the `bypass` tier is refused, and isolation between workers
    of the same OS user is directories, environment and the provider's permission settings.
    The development machine has neither tool, so the OS-level test of acceptance 7 is skipped
    there and runs where a sandbox exists.
47. **MCP is implemented directly**, not through an SDK: the tool subset of the protocol over a
    Unix socket, and a stdio relay the agent CLI starts as its MCP server. It is about a hundred
    lines and adds no dependency. Sockets live in a private directory under `/tmp` because Unix
    socket paths are limited to about a hundred bytes. The worker holds no token: the node
    agent keeps the per-worker token and attaches it when it forwards a call.
48. **The master is a supervised child process that only runs triage steps.** Each step is one
    short agent run whose only tools are the capability API, reached over the MCP bridge. The
    process holds no state: its prompt is rebuilt from the store (the new message, open threads,
    recent conversation). The master's account may be a vault-token, API-key or node-login
    account, never a pinned one.
49. **Triage is idempotent per message.** A thread is unique per originating message and a reply
    has a de-duplication id, so a master or conductor that dies in the middle of a step and
    runs it again opens one thread and sends one reply.
50. **Outbox delivery is at least once.** A row is marked `sending` before the call and `sent`
    after. A conductor killed between the two sends that one message again after restart; a
    chat service without idempotent sends then shows it twice. This window is one network call
    wide and is the only case; it is stated here rather than hidden.
51. **What happens when triage does not finish.** Timeout or failure: the step is cancelled and
    the raw message becomes a thread, so it is handled anyway. Usage limit: the message waits
    and is triaged at the reset; the operator is told once. Receipt: if no reply was produced
    within `chat.ackSeconds`, the conductor sends one itself.
52. **Capabilities are synchronous functions.** They record what was asked and return a handle;
    anything slow continues in a thread. A test fails if one becomes asynchronous or takes
    long with the node offline, which is the "no code path in triage awaits" rule of PLAN 5.0.
53. **A thread's result is the result of its last task that has one.** A correction delivered
    into a running task has no result of its own.
54. **Pairing uses a one-time code.** PLAN section 7 pairs the first message within five
    minutes. Here the operator sends `/pair <code>` with a code shown by the conductor, valid
    five minutes and burned after five wrong tries, so someone who finds the bot first cannot
    take the install.
55. **The store redacts every string it writes.** A canary test found that the purpose of a
    worker and the stored request of a thread kept a secret value that appeared in a prompt.
    Redaction now happens in the store's write path for all text, not per column.
56. **Usage caps count tasks.** `softTasksPerDay` tells the operator once a day, and
    `hardTasksPerDay` refuses new workers, over the last 24 hours. Tokens and cost are provider
    specific; a task count is not.
57. **Removing a node** stops its workers, revokes their grants, tells the node (which wipes
    and stops reconnecting), then deletes its key and closes the socket. **A policy change**
    stops running workers the new policy would not have allowed.
58. **Notification level and chat timings are configuration for now** (`chat.notifications`,
    `chat.ackSeconds` and so on). The settings of PLAN 5.16 take them over in milestone 7.

## Milestone 6: Telegram, command layer, dispatcher, follow-up routing

59. **The Telegram surface runs its own long-poll loop.** The library's built-in polling confirms
    a batch of updates before their handlers finish. Here the `getUpdates` offset moves past an
    update only after the message is stored, so Telegram delivers it again after a crash and
    the store ignores the duplicate. Someone who is not an operator gets nothing back, not even
    the call that stops a button's spinner. Text over 4096 characters is split at line breaks.
60. **Threads use topics where the chat has them** (forum chats) and reply chains with a short
    tag (`[t7]`) everywhere else. A message in a thread's topic, or a reply to one of its
    messages, goes to that thread without the master.
61. **Where an incoming message goes.** A command goes to the command layer; a reply or a topic
    message to its running thread; anything else to the master. Only the last needs the master.
    The "optional dispatcher" of the milestone list is this router plus `/run`, the
    deterministic way to start work when no master is configured or it is down.
    A reply or topic message that is only a request to stop ("stop", "stop that", "cancel
    it", "abort") stops that thread gracefully instead of being sent to its worker as text,
    so "stop that" works the same with the master down (PLAN 5.0 item 4).
62. **One command layer for the chat and the host CLI.** `fleetmind <command>` talks to the
    running conductor over a Unix socket in the data directory (mode 0600). A policy change
    typed in chat still becomes a proposal with its risks and an approval; on the host it
    applies at once and prints the risks, because whoever can use that socket owns the install.
63. **Commands that carry a credential** (`account token`, `secret set`) are handled from memory:
    the chat message is deleted where the surface can, and the stored copy keeps the command
    and the name only. If the conductor dies before handling one, the operator sends it again.
64. **Recovery after a conductor crash.** Each worker event is applied in one transaction (the
    event, the task and thread it finishes, the reply it queues) and acknowledged afterwards,
    so a half-applied event is impossible and an unacknowledged one is sent again.
    Reconciliation runs in two steps when a node connects: workers the node still runs are
    running again at once; a moment later, after the node has re-sent the events it held, the
    rest is repaired (a spawn that never reached the node is sent, a task that never reached it
    is dispatched, a job that ended meanwhile is released). Workers created after the node
    listed its workers are left alone. A follow-up for a worker that is still starting is
    queued and sent right after its first task.
65. **A chat message that keeps failing is dropped after eight attempts** and logged, so a chat
    that no longer exists cannot hold up every later message.
66. **The bundler keeps class names.** A dependency of the Telegram library recognises an abort
    signal by its class name; renamed classes made every request fail in the bundled conductor
    while the same code passed unbundled. The conductor kill test runs the bundle and caught it.
67. **Profiles are saved presets and nothing more**: an account, a tier and optionally nodes,
    applied by `run --profile`. A profile that asks for more than the node policy allows is
    refused like any other request.

## Milestone 4a: continuous mode

68. **A loop is a row plus a tick.** Its state, queue, backoff and counters live in the store;
    nothing is kept in memory. The engine looks at every loop on a timer and whenever a worker
    ends, and each step is one decision: settle the last attempt, check the budget, ask
    placement, read the queue, claim and spawn. A restart needs no recovery code of its own.
69. **Loop slots are a placement rule.** A loop iteration is an ordinary spawn flagged as
    belonging to a loop. Placement refuses it on a node whose policy has `loops: false`, and
    when the node already runs the lowest of `maxLoopWorkers` (policy), `maxWorkers` and
    `continuous.maxLoopWorkers` (the operator's setting) loop workers. Direct jobs do not count
    against that ceiling, so they keep their slot. One iteration per loop at a time.
70. **One row per attempt.** `loop_tasks` holds an attempt at a task: claimed, then done, failed
    or released. A unique index on the live claims of a queue decides which loop gets an item,
    so two loops on one queue cannot take the same one. A task of the loop's own list keeps
    its row and its place when an attempt fails; a copy records the attempt.
71. **What "done" means per queue.** A checklist item is done when the file says so: after a
    task ends the node reads the file again, and an item left unchecked is an iteration that
    changed nothing. An issue is done when its worker reported a result, and is not taken again
    while it stays open. A task that ends without any result counts as empty too. Three failed
    or empty iterations in a row pause the loop; a usage limit or a lost node is not a strike.
72. **Queues on a node are read inside the loop's scope.** The node checks its own policy
    (`loops`, the account, the scope) before it reads anything. A checklist must lie inside the
    scope's paths after symlinks are followed, and needs a named node, because the file is on
    one machine. Issues are listed with `gh` in a scrubbed environment with a home of its own
    and only the scope's secrets, so the token comes from the vault and never from whatever
    the user of that machine is signed in to. A queue that cannot be read three times in a row
    pauses the loop.
73. **Backoff.** A usage limit with a reset time waits until then; without one the wait starts
    at five minutes and doubles up to six hours. The operator is told once per stretch without
    a finished task, not per retry. No memory, no free slot or an offline node is a silent wait
    with a short retry, visible in `loops`. A loop also stops at its account's soft cap of tasks
    a day, which direct jobs may pass up to the hard cap.
74. **The handoff is the result of the previous attempt.** Each iteration is a fresh worker whose
    prompt ends with what the one before it reported. The context store of milestone 7 takes
    this over. `stop <loop>` gives the task back to the queue and asks the worker for a handoff:
    delivered into the running task where the adapter takes input, otherwise by interrupting
    and resuming the session. A worker that has not written it within a minute is killed.
    `resume` works on a paused or a stopped loop.
75. **Who may start a loop.** The operator's own command (chat or host) starts it at once: it
    widens nothing and they could start the same workers one by one. A loop the master asks for
    waits for the operator when a node it could use lists `loop_start` under
    `requireApprovalFor`; the master cannot resume a loop that waits. With approvals off such a
    request is refused. `continuous.enabled` must be on for any loop.
76. **`loops.add` is an extra capability.** The plan lets the master append to its task list in
    chat and names no call for it, so there is one, next to `loop add` in the command layer.
77. **Budget in the MVP** is tasks a day and hours of the day, per loop or from
    `continuous.budget`. A share of the weekly limit is phase 2, as the plan says.
78. **The daily report** covers the time since the previous one: tasks done (with links for
    issues), attempts that failed or were given back and why, time spent backing off, usage as
    the provider reported it, what waits on the operator and what comes next. A loop that did
    nothing sends nothing; `loops report` shows it on demand.
79. **A stopping conductor leaves waiting instructions alone.** An instruction still waiting for
    its node when the conductor stops is neither failed nor retried by the old process; the
    next start settles it from what the node reports. Found by the loop restart test.
80. **A lost worker keeps its claim for two minutes.** A node that drops for a moment usually
    returns with its worker still at work, and the worker is taken back. Only when it is still
    lost after that does the loop release the claim and give the task to another worker; the
    first worker is then abandoned, and stopped if its node returns with it.

## Milestone 7: settings, connectors, attribution, context, artifacts, install

81. **A setting is a path into the configuration schema.** The schema that loads `config.yaml`
    validates every value and holds the shipped default, so chat, CLI and the web form cannot
    disagree on what is valid. The registry only adds where a key may be overridden (global,
    node, project), whether it is live, and whether it is sensitive.
82. **Scopes per key.** Limits that describe a machine (`limits.maxWorkers`,
    `limits.minFreeMemMB`, `continuous.maxLoopWorkers`) are global or per node. Limits that
    describe an account (`limits.maxConcurrentPerAccount`) are global or per project; the usage
    caps are global. `approvals.mode`, the chat bounds and quiet hours are global only.
83. **The stricter of policy and setting applies.** `limits.maxWorkers` is capped by the node
    policy's `maxWorkers`, `continuous.maxLoopWorkers` by its `maxLoopWorkers`, and
    `continuous.enabled` needs its `loops`. An account's own `maxConcurrent` and usage caps are
    ceilings in the same way. Every answer that sets or shows a capped value says which one won.
84. **Sensitive changes are confirmed in the chat whatever `approvals.mode` says**, because the
    mode is itself a setting: nothing else could switch chat approvals back on. With no chat
    paired the change is refused, and the default can still be set in `config.yaml`. A pending
    change is a proposal row with its own kind; the host CLI cannot confirm it.
85. **What a running worker keeps.** A worker records every effective setting when it starts.
    Limits and continuous mode are read at each placement instead, so they apply to the next
    spawn at once and never stop a running worker. A thread reports at the level its worker
    started with.
86. **Quiet hours hold messages in the outbox.** A report that is not a blocker gets a
    not-before time; failures and questions go out at once.
87. **Durations are written `30m`, `1h`, `7d`** in settings and configuration
    (`approvals.grantTtl` replaces `grantSeconds`); `notifications.level` replaces
    `chat.notifications`.
88. **The conductor serves the repository's install script with two values filled in:** its URL
    and the SHA-256 of the node agent bundle. A copy taken from the repository has neither and
    refuses to run without `--url` and `--sha256`. The script never fetches the checksum from
    the server it downloads from, never installs Node.js, and never changes the permissions of
    a directory that already exists.
89. **A packaged conductor keeps the repository layout** for the node bundle and the install
    script (`apps/node/dist/`, `scripts/`), next to its own bundle and migrations. The Docker
    image and the conductor unit use that layout; there is no configuration key for it.
90. **The node agent writes `status.json`.** It marks itself connected when its session is
    still open one second after its auth message (a refusal arrives within milliseconds).
    `fleetmind-node status` reports not connected when the recorded process is gone. The install
    script waits on this before it prints `node online`.
91. **One node per user under a fixed service name.** `fleetmind-node uninstall` removes a unit
    only if the unit names its own state directory, deletes a state directory only if it holds
    an enrolment, and removes only the files the script added, never the whole install
    directory.
92. **Node units are lightly hardened**, because workers need the sandbox tools and the normal
    filesystem, and most namespace options fail in user units. The conductor's system unit is
    hardened strictly. On macOS the script tries the `gui` domain first, then `user`, so an
    install over SSH works.
93. **`fleetmind setup`** defaults `approvals.mode` to `off`, refuses to overwrite a
    configuration without `--force`, and takes the bot token only from the environment or a
    hidden prompt, never from a flag. The token goes to the encrypted vault; the configuration
    file holds no secret.
94. **Mockups before UI.** The MVP screens are proposed as static pages under `docs/mockups/`
    in their own pull request. The milestone builds everything behind the screens (login link,
    session, the data each screen reads, the settings form's endpoint) and no screen.
95. **A worker's output directory is inside its working directory.** `FLEETMIND_OUT` is
    `<worker>/work/out`, so any tier that may edit the working directory can write artifacts
    with the adapters' existing permission rules. A read-only worker produces none. Only files
    are registered; directories and repositories as one artifact are left for later.
96. **Artifacts are found by polling.** The node scans the output directory every five seconds
    and once more when the worker ends, copies each file into its own artifact store and
    reports the metadata. Links are never followed. One artifact id per worker and path, so a
    rescan updates the same record; only a final artifact can be moved or copied.
97. **Rule precedence for artifacts.** Most specific wins (artifact, then account, then the
    node policy, then the settings `artifacts.default` and `artifacts.retention` the worker
    was started with), except that an account's `leaveHome: false` is a deny that nothing more
    specific can lift. A node policy that names a home wins over the setting; whether a move
    is allowed is always decided by the policies of both nodes, never by a setting.
98. **Transfer wire format.** A new 32-byte key per attempt, sealed to the destination's box
    key with the transfer id as associated data. The header (artifact id, hash, size, chunk
    size) is signed by the source. Each chunk is AES-GCM with its index in the nonce and the
    associated data. The conductor forwards frames only between a transfer's own two nodes.
99. **Resume is driven by the conductor.** A transfer whose node goes offline returns to
    `queued`; on reconnect the destination reports its chunk bitmap and the source sends what
    is missing. A transfer expires after an hour. `committed` means the destination verified
    its copy and the source copy of a move is not deleted yet; deletion is retried.
100. **The node is the source of truth for copies.** Its state frame is reconciled against the
     registry: copies it no longer lists are dropped, and content it still holds for a
     tombstoned artifact is deleted.
101. **Restricted artifacts.** A file that contains a secret value the node released is marked
     restricted, is not moved, and the operator decides with `artifact release` or
     `artifact delete`. A hash mismatch discards the copy, fails the transfer without a retry
     and tells the operator.
102. **Left out of the artifacts slice:** bandwidth caps, eviction of the oldest artifacts at
     a node's disk cap (built later, decision 421), and changing retention by
     command. Large files are hashed synchronously during a scan.
103. **Context access is the intersection of node and account.** A worker may read or write a
     classification only if the node policy's `context` lists it, and the account's
     `caps.context` lists it when the account sets one. Both are read at every call, so a
     policy change applies at once. An unclassified note is invisible to every agent: the
     operator's `context.mapping` (by folder or tag, first match wins) decides first, then the
     note's own front matter. A refused read looks exactly like a missing note.
104. **The master's view of the context.** It reads, searches and writes only within its own
     account's `caps.context`. For routing it also gets the title, class and status of every
     other labelled note, and cannot search them, since a search would reveal what they hold.
105. **Agents never change an existing note.** A capture that edits a canonical note always
     becomes a new inbox entry plus a conflict row and a line to the operator; only the
     operator's `context promote` writes a canonical note. Captures are new files with unique
     names, so two at the same moment both survive.
106. **Required handoff.** Every job with a project leaves a handoff note: the one its worker
     captured, or one the conductor writes from the task's result. The context pack holds, in
     order, the project hub, the newest readable handoff, the project's decisions and the top
     search hits for the task, cut to `context.packTokens`. No project, no pack.
107. **The context store's git runs apart from the host's configuration** (no hooks, no
     signing), with one commit per write authored by whoever wrote it. Without git on the
     conductor host the store works the same with no history. Only known secret values are
     rejected in a write; there is no pattern scanner.
108. **Left out of the context slice:** choosing an external provider by configuration (the
     interface and a stub exist), encryption of context that must stay on a class of nodes,
     and hiding restricted titles in a chat marked as shared.
109. **The agent sees one MCP server.** A worker's agent CLI is configured with the node's
     bridge and nothing else. Behind it a per-worker gateway offers the tools of every
     connection the worker may use (`<connection>__<tool>`), makes each call itself, and holds
     the credentials in the node agent's memory. So a connection's token never enters the
     worker, the agent's MCP configuration holds no credential, and every write crosses one
     point. The configuration is a file of the worker alone, outside its working directory, and
     never an argument.
110. **Which connections a worker gets.** Every connection that passes the whole rule for its
     node and account: the node policy lists it, the connection lists the node and the account,
     and the labels agree. The node checks its own policy again and refuses a spawn that
     carries one it does not list. A request for one more is denied with the reason: adding or
     widening a connection is a policy change, which only the operator approves.
111. **A connection's credential is a vault secret named in its configuration.** It is sealed
     to the worker's node, bound to worker, connection and key, when the worker is created. A
     connection whose secret is missing is left out of that worker and audited; the job runs.
     OAuth connectors, and with them the `oauth_states` table, are phase 2 and not created.
112. **The `api` kind is one tool.** `<connection>__request` takes a method, a path under the
     connection's base address, a query and a JSON body; the node adds the token and follows
     no redirect. Anything but GET and HEAD is a write.
113. **The `cli` kind is a secrets manager with one allowed invocation.** The connection names
     the program and its "get" command line with `{name}` in it. A wrapper of that name on the
     worker's PATH hands the command line to the node, which runs the real program with the
     tool's own token only when the line matches and the name is in the worker's scope. The
     value it prints is then redacted in everything the node reports.
114. **A repository's `.mcp.json` counts only when the node policy names its servers**
     (`repo:<name>` under `master.connections`), and such a server runs as confined as the
     worker itself, since the file is the repository's. It is read-only while attribution is
     omitted, because nothing is known about how it writes.
115. **The outbound-write gate is on the node, at the gateway.** A tool that does not declare
     itself read-only is a write. For a write the gate checks the route (a connection that
     brands what it writes, or whose branding is not known, is read-only unless the operator
     accepted the label for that service) and then the content. It never alters anything: it
     lets the write through or answers with the reason and the exact matches.
116. **Content rules are patterns for attribution phrasing**, in `packages/core`, with a corpus
     test of marker and non-marker texts: trailers that name a tool, "generated with" lines,
     labels such as "AI-generated", session links, a model speaking of itself, and tool or bot
     identities in fields that name an author. Tool names that are ordinary words count only
     when capitalised. Wording with no rule passes; that is the stated limit of the check.
117. **Command-line writes pass the gate through wrappers.** `git` and `gh` wrappers come
     first on a worker's PATH. A push is read where it happens (the outgoing commits: message,
     author, committer, added lines) and shown to the node's gate before the real push runs;
     the same for the text of a pull request, issue, comment or release. This is a checkpoint
     for an agent that uses the tools on its PATH: below the `bypass` tier the permission
     settings allow commands by name, which resolve to the wrappers; an agent that goes around
     its own PATH is held by its tier and sandbox, not by the wrapper. The node does not run
     git on a worker's repository itself, since that repository's configuration is the
     worker's to write. A push is also refused when it holds a secret value the node released,
     whatever the attribution setting.
118. **What the conductor does with the gate's reports.** Each refusal is an audit entry
     (`attribution.blocked`, `attribution.rerouted`) with worker, thread, service, connection,
     rule and a hash of the text. After three refusals of the same item the thread asks the
     operator. A job that ends with a refused write still undone is a failed thread that says
     so. A write with no plain route is kept with its thread, which waits; when a route exists
     (a connection added or changed, a policy change, `attribution.allowBranded` confirmed in
     the chat) the thread continues with a new worker that makes the write.
119. **Minor layers.** Every adapter gets the same instructions (write as the operator, add no
     attribution, the route for each service) and has its provider's attribution switches
     turned off; commits use `git.identity`. The probe that would test how a connection
     writes is phase 2: branding is what the operator declares, and "not declared" counts as
     branding.
120. **The web side is built in two halves.** Everything behind the screens is here: sign-in,
     sessions, the data each MVP screen reads (as JSON), the live thread timeline (Server-Sent
     Events) and the settings form's endpoint. The HTML screens wait for their approved
     mockups (PLAN 5.18); they will render this data and add no state of their own.
121. **Web sign-in.** `web` in the chat or on the host returns a link with a random token that
     works once, within five minutes. Opening it sets an HttpOnly, SameSite=Strict session
     cookie (Secure when the page is served over HTTPS) that lasts twelve hours. Only hashes of
     tokens and session ids are stored, so a copy of the database opens nothing. `web logout`
     ends every session. The page answers only under its own address or `web.publicUrl`, so a
     page on another site cannot reach it through a borrowed host name.
122. **Every web write carries the session's anti-forgery token** (header or form field),
     compared in constant time. The settings endpoint calls the same request path as `set` in
     the chat, so validation, ceilings, sensitive-key confirmation and audit are the same.
     Every response is redacted once more on the way out.

## Milestone 8: docs, hardening, final review

123. **The adapter interface as built is wider than PLAN 5.8**, and `docs/ADAPTERS.md` documents
     the built one: `AdapterCapabilities.midTaskInput`, `ProfileHealth` as `{ loggedIn, detail }`
     (limits come from `limit_hit` events, not from a profile check), the extra `StartSpec`
     fields (private directory, credential, instructions, MCP configuration, attribution,
     wrappers, model, resume), `sessionRef` on the handle and on `done`, and a contract kit
     that also checks instructions, health, usage, resume and input. Adapters are registered
     in code (`adapters` on the node and the conductor, `claude-code` by default) and must
     also be listed in the node policy's `master.adapters`. The subscription-then-key
     fallback of 5.8 belongs to the API-key adapters of phase 2.
124. **Network egress is limited by the permission tier, not by the OS.** The `network` scope
     becomes the agent's own fetch rules; the sandboxes confine files, not sockets, because a
     worker must reach its provider. A worker allowed to run shell commands can reach any
     host. Per-node egress filtering is phase 2; `docs/SECURITY-MODEL.md` states the limit.
125. **No OS user per worker.** Workers run as the node's user, confined by the sandbox where
     one exists. An unsandboxed node is documented in `docs/INSTALL.md` (install bubblewrap, or
     `"sandbox": "required"` to refuse workers without one) and refuses the `bypass` tier.
126. **The job-end check scans what the job hands over, not the whole working tree.** Output
     files are scanned for released secret values, and a `git push` carrying one is refused
     by the wrapper (decision 117). A full working-tree scan for credentials and injected MCP
     configuration is phase 2.
127. **What the plan names and the build simplifies, recorded once:** permissions on the
     command line instead of managed settings files (decision 25), credentials through the
     worker's environment instead of a tmpfs file (decision 45), a whole-file SHA-256 instead
     of a Merkle root for transfers (each chunk is sealed with an AEAD, so a changed chunk fails
     to open and is sent again), known-value secret checks
     in the context store without a pattern scanner or per-class encryption (decisions 107,
     108), and `requireApprovalFor` editable by the operator only. Each is a stated limit in
     `docs/SECURITY-MODEL.md` section 9.
128. **CI pins the gitleaks download by checksum** and runs `pnpm audit --prod`, matching the
     static checks of the test plan.
129. **Sandboxes hide the data directory of a conductor on the same machine.** A node agent run
     by the same OS user as a conductor could otherwise give a sandboxed worker (even in
     `bypass`) the vault, its key file and the admin socket, which applies policy at once. Each
     conductor appends its data directory to `~/.config/fleetmind/conductor-dirs`
     (`FLEETMIND_CONDUCTOR_DIRS_FILE` overrides the path), and the node hides every listed
     directory. A conductor that cannot write the file starts anyway and logs a warning. A
     different OS user needs nothing: the data directory is mode 0700.
130. **A project's id is its name.** The `project` text columns of threads, loops, workers,
     settings, context notes and artifacts already hold the name, so `projects` is keyed by it
     and they reference it by value instead of a new foreign key. Work that names a project
     registers it on its first spawn (an invalid name is refused as `bad_project`), so no
     existing caller breaks. Master chats are not tied to a project; node chats may be.
131. **A project pin narrows placement and applies at once, in chat too.** `project pin` and
     `unpin` are checked by the scheduler before the account and node policy rules
     (`project_pin`), so they can only remove candidates, never add one. That is why they need
     no proposal. An archived project refuses new work (`project_archived`, not transient).
132. **The web page is a chat surface.** A web chat's messages are ordinary `chat_messages`
     with surface `web` and `chat_ref` = the web chat id, so the receipt, the outbox, triage,
     thread reports and redaction of pasted credentials work as on any chat. The surface signs
     its own operators in (the web session), so it pairs nobody. A web chat with a task or a
     node as its target never reaches the master.
133. **A node chat is a thread pinned to that node.** Each message while its thread runs is a
     follow-up; a message after it ended opens a new thread whose prompt carries the last
     twelve turns as text (a provider session per chat is a later step). It runs with the
     default strict scope and asks for access like any worker.
134. **Inline approvals from the web, except sensitive settings.** The web answers the same
     one-time approvals as a chat button (bound to the signed-in operator, once, before it
     expires). A sensitive setting stays confirmed on the chat service, as 5.16 requires, so a
     stolen web session cannot both ask for and confirm one.
135. **Sign-in from the web is a device flow on the node.** `account.login` runs the
     provider's `loginCommand` in the account's profile directory with no terminal and a
     minimal environment; the node reports the first https link and device code it prints
     (`login.status`) and then whether the profile is signed in. The conductor keeps the link
     and code for 15 minutes and never a credential. A provider whose sign-in needs typed
     input fails cleanly and says to run `fleetmind-node login` on the node. Allowing an
     account on a node stays a policy change (`account nodes`, `policy allow`).
136. **`chat.defaultTarget` and `ui.language` are global settings.** An unavailable default
     node falls back to the master. `ui.language` accepts only `en` until a catalogue ships;
     moving every reply string into one catalogue is part of the UI milestone, with the
     screens.
137. **A seatbelt worker may stat the directories above its own places.** Its directories live
     inside the hidden state directory, and on macOS a denied `stat` of a parent breaks path
     resolution (Node's `realpathSync`, git). The profile allows `file-read-metadata` on exactly
     those parents, by literal path: no listing, no contents, and their names are already in the
     worker's own path. Bubblewrap needs nothing: the hidden directory is an empty tmpfs.
138. **Tests whose subject is not the sandbox may turn it off for their node** (`sandbox` in the
     node options). The attribution tests use a stand-in `gh` and local git remotes that write
     outside a worker's places, which any sandbox refuses; the sandbox has its own tests, and a
     live one runs on every host that has a sandbox.
139. **The screens are server-rendered by the conductor, from a small escaping template.**
     `apps/conductor/src/ui/` holds one `html` tagged template that escapes every value unless
     it is marked as markup, the components of the mockups (`docs/mockups/src/lib.mjs`) ported
     to it, and one module per screen group. Screens are listed in `PAGES` with the mockup each
     implements; a screen group adds its own lines. No frontend framework (PLAN 5.18). Every
     page is redacted once more as a whole before it leaves, like every JSON answer.
140. **Pages run no inline code.** The page policy is `default-src 'none'` with scripts,
     styles, fonts and images from the conductor only (`data:` images for previews) and no
     `unsafe-inline`; one script (`web/app.js`) adds what the pages need beyond reading. The
     stylesheet is a copy of the approved `docs/mockups/style.css`; what the live app needs on
     top of it is in `web/app.css`, so the copy can be refreshed from the mockups as it is.
141. **Read-only screens refresh by polling, the chat streams.** Fleet, node, artifacts and
     audit reload their main column every 10 seconds while the page is visible and keep the
     last data with a note when the conductor does not answer (mockup `fleet-error.html`).
     Server-Sent Events stay for the chat and the task timeline, where order and latency matter.
142. **Settings are saved one key per request, through the same endpoint as before.** The form
     tracks changed rows, shows the save bar, and posts each change to `/api/settings`, which
     applies it as `set` in the chat does (a sensitive key waits for the chat). Writes need the
     page script; reading works without it.
143. **The web UI is installable (PWA).** A manifest, PNG icons drawn by
     `scripts/make-icons.mjs` (no image tool needed) and a service worker served at `/sw.js`.
     The worker caches only the static files; pages and data carry the operator's state and are
     never cached. It shows a push notification when one arrives; sending web push from the
     conductor is a separate step.
144. **Until the chat screen is registered, `/` opens the fleet.** The chat screens belong to
     another screen group; `/` goes to whatever `PAGES` serves there, else to `/fleet`.
     `GET /api/me` replaces the JSON that `/` used to answer.
145. **Artifact previews are made on the home node, on demand, and kept in memory.** The
     conductor asks the node that keeps a file for `artifact.preview` once per version of it
     (id and hash) and shows the answer on the next refresh; a screen never waits for a node.
     The node sends at most twelve lines of the first 4 KB, masked with the secret values it
     knows, or an image of at most 128 KB recognised by its first bytes (PNG, JPEG, GIF, WebP;
     never SVG, which can carry code). It refuses for a file that holds a secret, that may not
     leave the node (`leaveHome: false`), or when its policy keeps artifact names private.
146. **The chats Telegram answers are the paired chats, not a free-form setting.** The plan's
     `surfaces.telegram.allowedChats` is the list of paired operator chats: a chat joins it only
     by sending a one-time pairing code from that chat, so there is nothing to type into a
     settings field. Settings › Chat surfaces lists them. `surfaces.telegram.topics` is a real
     global, live setting: off, a new thread stays in the main chat instead of opening a topic.
     The Telegram surface reports whether polling works and when the last update came in.
147. **Skills are folders on the node, loaded by the node's policy.** A node reports the
     folders under `skills/` in its data directory that hold a `SKILL.md` (name, version,
     description and source from its front matter) with its metrics. The policy gains
     `master.skills` (names, or `*`), so turning a skill on for a node is an ordinary policy
     proposal, and the node loads only skills its own copy of the policy lists, whatever the
     conductor asks for. `skills.enabled` (global or per project) narrows that list and never
     widens it. The claude-code adapter copies a worker's skills into a plugin in the worker's
     private directory and passes it with `--plugin-dir`, so a worker sees its own skills and
     nothing it changes there outlives it. Installing, updating and removing a skill is done
     on the node; the screen shows what is there.
148. **Passkeys without attestation, verified with the standard library.** The operator adds a
     passkey from Settings › Security in a session opened by a chat link, and signs in with it
     afterwards. The browser hands over the public key (`getPublicKey()`) and the authenticator
     data, so no CBOR parser is needed; attestation is `none` (one operator, own devices). The
     relying party is the host of the web address; every ceremony uses a one-time challenge
     that lives five minutes in memory, its client data must name this origin, and a sign-in is
     a signature over the authenticator data and the client data hash, checked with
     `crypto.verify` against the stored key (ES256 or RS256). A counter that does not grow is
     refused. The one-time chat link stays as the fallback and the way to add the first key.
149. **Web push is sent by the conductor itself, with no text of the work in it.** The installed
     app subscribes from Settings › Notifications; the conductor keeps the subscription and
     makes its application server (VAPID) key once, in the vault. A push says only that a
     request waits or that task `tN` is done or failed, and opens the app; the details are read
     after sign-in, since a phone's lock screen is not private. Payloads are encrypted for the
     browser (RFC 8291) and signed for the push service (RFC 8292) with the standard library. An
     endpoint must be HTTPS (plain HTTP only on this machine, for tests); one the push service
     says is gone is dropped. Push is a convenience next to the chat surfaces, which still
     carry every approval.
150. **The page script reads its strings from the catalogue too.** Every page carries the
     `client.*` strings of the message catalogue on `<body data-messages>`, and `web/app.js`
     shows only those (`msg(id, values)`); a test fails if an English sentence is written into
     the script. The offline page of the service worker is the one exception: it is shown when
     the conductor cannot be reached, so it cannot ask it for its words.
156. **Model and effort come from the adapter, narrowed by the account and the node.** Each
     adapter lists the models and effort levels it takes (`capabilities().models`,
     `efforts`); `accounts.caps.models` and the node policy's `models` narrow the list, and the
     node checks the model again before it runs a turn. No model means the provider's default.
     A change applies at the next turn: the node starts a new process on the same session.
     Effort levels are not narrowed by policy (the plan names no such list).
157. **Tasks keep their model and effort; their project stays on the worker.** `tasks.model` and
     `tasks.effort` are copied when a task starts. The plan's `tasks.project_id` is not added:
     worker rows are kept as history and already carry the project, so the task history reads
     it from there.
158. **The master's model is changeable from the web chat** (was read-only; changed by the
     owner on 2026-12-01, see 275 to 278). It is the setting `master.model`, which starts from the
     configuration's value. A node chat keeps its pair on the chat (`chats.model`,
     `chats.effort`), because each turn after the last one ended is a new agent.
159. **What the master does in another chat is a message there, marked `via master`.** Notes
     and messages carry `via: { by: 'master', request }` with the id of the operator's message
     that asked. A task chat is opened when the master first acts on a task that has none. A
     message the master writes into a node chat goes through the web surface like a typed one,
     on behalf of the first operator (one operator per install, PLAN 5.9), so routing, receipt
     and policy are the operator's own.
160. **A paused node is a placement rule, checked before the ones that pass by themselves.**
     `node_paused` is a transient refusal: a thread that names the node waits, a loop backs off
     and retries, and nothing is lost. It is checked after the policy rules and before the
     account and memory rules, so the operator reads "is paused" rather than a busy account.
     "Stop now" stops the workers gracefully (each writes its handoff), not with a kill.
     Pausing and resuming apply at once from the chat, the host, the master and the web: a
     pause only narrows what may run, and a resume gives back only what the policy allows.
161. **The node screen's Pause and Resume buttons follow the approved design language.** The
     owner asked for them on the approved node screen (2026-11-30) and for the mockups to gain
     them when the screen is built; they are plain forms with the anti-forgery token that work
     without the page script, next to the existing banner and button pieces.
162. **Moving the master: the snapshot travels inside signed instructions, sealed per chunk.**
     The old conductor seals each chunk to the target node's X25519 key with `move id:index` as
     associated data and sends it as a `conductor.chunk` instruction over the node's existing
     channel; the whole bundle has a hash the node checks. No second channel, no relay that
     sees plaintext. The conductor program on the target unpacks it (`fleetmind
     transfer-receive`), so the node agent holds no conductor code.
163. **The new conductor gets a new key and re-signs the node policies.** Policies are signed by
     the conductor key, so the receiving step re-signs every policy the old key signed. The
     old key stays in the old vault and is deleted when it retires.
164. **While frozen, node frames are not read.** The hub only reads instruction results; worker
     events stay unacknowledged on the nodes and are sent to whichever conductor the node talks
     to next (the new one after a move, the same one after a rollback, which reconnects every
     node to make them resend). A node's first session with the new conductor says which key
     it moved from, so its newer instruction counter is taken over instead of reported as a
     mismatch.
165. **Moving the master is a host command only.** `transfer` runs from the conductor host's
     CLI, not from a chat or the master; the web flow is a "Later" screen. The started
     conductor runs as a background process on the target; installing its service unit is a
     documented step (`docs/INSTALL.md` 4).
166. **Save and move works on threads; other workers stop.** Pausing with `move` asks each
     running thread's worker (a follow-up, like a loop's stop) to save its work and write a
     handoff; its answer is the handoff, and the thread starts again with its original prompt
     plus that handoff, pinned to the named node or placed freely. Workers that are not part of
     a thread (loops, bare spawns) are stopped as with `now`: a loop already gives its task back
     with a handoff. Saving means committing and pushing where the repository allows, asked in
     the prompt; no snapshot of the working directory is taken beyond what the artifact registry
     already tracks. A worker that does not answer within 60 s is killed and the thread moves
     with a note that no handoff came. Moved work never fails for want of a node: it waits.
167. **A web-only install has an operator.** There is one operator. `fleetmind web` on the host
     signs in as the operator paired from a chat service, or, when none is paired yet, creates
     one on the `web` surface whose notices go to the master's web chat. A web session that is
     not the operator (a link made for another actor) has its chat messages refused with an
     error the page shows; nothing is dropped without a word.
168. **Sign-in by access proxy settings live in the config file, not in settings.** Which proxy
     vouches for the operator, and the operator's e-mail, are install facts like `publicUrl`;
     changing them from a chat or the web would let a session widen who can sign in. The plan's
     settings table lists them for completeness; they are read from `web:` in `config.yaml`.
169. **Header-mode proxy identity is believed only from listed addresses, and Cloudflare Access
     keys are fetched at most once a minute.** An unknown key id cannot turn requests into
     outbound fetches. A missing or bad identity falls through to the normal sign-in screen and
     is audited as `web.proxy_refused`.
170. **The Continue post is tied to the browser that opened the link** with a `SameSite=Strict`
     cookie scoped to `/login` and an origin check. A refused post (no cookie) does not burn
     the link, so a real browser can still use it.
171. **Languages are one line in every worker's and the master's instructions.** `chat.language`
     and `output.language` are global or per project (not per node: a language belongs to the
     operator or the work, not the machine). The master uses the global values, since it
     triages across projects.
172. **Backups are sealed to the public half of the recovery key.** The conductor has to make
     backups on a schedule without the operator, yet must not hold the key that opens them. The
     recovery key seeds an X25519 key pair; the conductor keeps only the public key and seals
     every archive to it, the same sealed box that moves the master uses. Losing the recovery
     key means the archives cannot be opened; rotating it (`backup init` again) applies to the
     next archives only.
173. **The recovery key is base32 text, not a word list.** 52 Crockford base32 characters in
     groups of four, forgiving case, spaces and look-alike letters. A word list would add a
     dependency or a large table for little gain; a QR code is for the web screen.
174. **A backup reuses the move bundle.** The snapshot, data files, vault key and config are
     packed exactly as for moving the master (5.19), so restore and receive share one unpacking
     path and one digest check. Restore writes only into an empty directory and removes what it
     wrote when a check fails.
175. **Retention keeps the newest archive of each of the last `daily` days, then of each of the
     `weekly` weeks before those days.** A git target keeps pruned archives in its history
     (encrypted); pruning that history is the operator's choice.
176. **A failed backup is told once per run of failures**, and the scheduled run tries once a
     day; `backup now` tries at any time. The context mirror never fails a backup; its failure
     is logged and audited.
177. **Milestones 10 and 11 ship in one pull request.** Their UI parts (the Continue page is the
     only one built, as a state of the approved sign-in screen; the passkey prompt and Settings >
     Backups wait for the v3 mockups) are reviewed together, and both are small.

## Milestone 12: Connections, custom MCP servers and Telegram setup

Numbered from 180 so the milestones built side by side do not collide.

180. **Telegram: a BotFather link and one paste, not a managed bot.** Bot API 9.6 added managed
     bots (`https://t.me/newbot/{manager}/{username}?name=…`, `getManagedBotToken`), but only a
     bot that already has Bot Management Mode can create them. A new install has no bot, and a
     manager bot run by the project would hold the token of every user's bot, which a
     self-hosted conductor must not depend on. So "Connect Telegram" opens BotFather with a
     suggested name and username; the operator pastes the token or forwards BotFather's whole
     message once. The conductor then checks it with `getMe`, removes any webhook, sets the
     command menu, description and short description, starts polling at once and returns a
     `https://t.me/<bot>?start=<code>` link that pairs the chat in one tap (the same one-time
     code as `/pair`, five minutes). Checked against the Bot API changelog up to 10.5.
181. **A bot connected from the page starts with the conductor.** Its token goes to the
     conductor's own vault file (`_internal/telegram-token`, as `fleetmind setup` does) and a
     flag in the store says it is connected, so no config file is rewritten. A token in the
     environment wins and cannot be changed or removed from the page. Disconnecting forgets the
     token and stops polling; paired chats stay paired.
182. **Remote MCP servers speak streamable HTTP only.** A server that answers with an event
     stream is read as before; the older HTTP+SSE transport (a GET stream plus a separate POST
     address), deprecated by the MCP specification, is not implemented.
183. **OAuth for a remote MCP server is run by the conductor, with dynamic registration.**
     Discovery follows the MCP authorization spec: the `resource_metadata` of a 401, else the
     well-known protected-resource address, then the authorization server's metadata
     (RFC 8414, then OpenID configuration). PKCE with S256 is required: a server that does not
     list it is refused. The client registers itself (RFC 7591) as a public client; a server
     with no registration endpoint is refused with a clear message, since there is no place
     yet to type a client id. The `state` is single-use, bound to the operator and the
     connection, and expires after ten minutes; the callback is `<web url>/oauth/callback` and
     needs no session, since the state is the proof. Tokens and the registered client live in
     the conductor's vault file, never in the store. At spawn the conductor hands the node a
     fresh access token, sealed to it like any connection secret, refreshing first when less
     than a minute is left (one refresh at a time per connection, as rotated refresh tokens are
     single-use). A worker that outlives its access token loses that connection's tools until
     its next spawn. This supersedes the "phase 2" note of decision 111 for remote MCP servers;
     OAuth connectors for other services stay phase 2.
184. **The tool list is the operator's word.** A connection may list each tool of its server as
     `read`, `write` or `blocked`; with a list, a tool not in it is blocked, and `read` tools
     skip the outbound-write gate (as a tool the server marks read-only does). Without a list
     the server's own read-only marks decide, as before. A connection that brands what it
     writes still offers only its `read` tools. Header values (`headers: {Name: SECRET}`) are
     vault secrets sent with the token, under keys the node knows as `header:<Name>`.
185. **Project scope narrows, it never widens.** `allowedProjects` empty means every project;
     with names, a worker gets the connection only when its job belongs to one of them, on top
     of the node, account and classification rule.
186. **Test connection.** A remote server is reached from the conductor with the connection's
     real credentials; a local (stdio) server is started on a node the operator names, which
     must be allowed to run it (its policy lists the connection and the connection lists the
     node), with secrets sealed under a test-only binding. Both list the tools with what the
     operator allows of each, and every test is audited with its outcome.

## Milestone 13: voice messages

Numbered from 190, for the same reason as milestone 12.

190. **A voice message is stored before it is heard.** Its audio is written to
     `<data dir>/voice-inbox/<message id>` (owner-only) in the same step that stores the
     message, so the chat service can forget it; the receipt timer runs while it is
     transcribed, and the file is deleted as soon as transcription ends, whatever the outcome.
     After a restart a message still marked pending is transcribed again from its file; a file
     with no pending message is deleted at start. The audio is fetched from the chat service
     only once the sender is known to be the operator.
191. **Providers are commands or one HTTP API.** `whisper-local` and `piper-local` run a command
     the operator configures (`voice.whisperCommand`, `voice.piperCommand`, with `{file}` for the
     audio), so any local engine fits behind a small wrapper (for example whisper.cpp or
     faster-whisper with a format converter, or Piper). The local recogniser prints plain text,
     or JSON with per-word `probability`. `http` speaks the OpenAI-compatible
     `/audio/transcriptions` and `/audio/speech` routes, with the key as a vault secret. The
     provider choice is a setting (`voice.stt`, `voice.tts`); the commands and the URL are
     install facts in the config file.
192. **"A word that changes the meaning" is a heuristic.** A word below `voice.confirmBelow`
     (0.5) asks for confirmation unless it is a filler word or shorter than three letters;
     numbers and negations always ask. A provider that gives no per-word confidence never
     asks. The transcript is always echoed ("Heard: …"); while a confirmation is open, a yes
     sends the voice message on, and anything else drops it and is handled as a new message.
193. **Spoken replies are Telegram's, and follow the text.** `surfaces.telegram.voiceReplies`
     (`off`, `on-voice`, `always`) adds a voice note after a reply; receipts and notices stay
     text only. Opus in OGG is sent as a voice note, other formats as an audio file. A reply
     whose speech fails goes as text alone. The web composer can send recordings
     (`POST /api/chats/<id>/voice`, raw `audio/*`, at most 10 MB, the anti-forgery token in
     its header); answers on the web stay text.
## Milestones 14 and 16

Numbered from 200 so the milestones built side by side do not collide.

200. **One usage meter per account: the newest report per window.** Provider limits belong to
     the account, so every node using it reports the same windows; adding them up would count
     one limit several times. The newest report of each window counts, a window whose reset
     time has passed reads as empty, and the meter is the fullest window.
201. **Usage limits in percent are new settings.** `limits.usageSoftPercent` (80) and
     `limits.usageHardPercent` (100) sit beside the task caps of 5.5, which stay as they were.
     Past the soft one an account is placed only when no other fits or when it is named; at the
     hard one it takes no new work until the window resets. Raising the hard one is sensitive.
202. **Adapters report usage as a `limits` event.** Windows named `session`, `weekly` or the
     provider's own, with a percent when known and a reset time. The Claude Code adapter maps
     its `rate_limit_event` (five-hour and seven-day windows, utilization when given).
203. **A remote sign-in takes one code.** The node runs the provider's sign-in with a pipe on
     standard input; the conductor sends the code the operator pasted, as a signed instruction
     to that node only, once per sign-in. The code is not stored or audited, only the fact that
     one was sent.
204. **Nested radii are concentric** (owner, 2026-12-01). A tile inside a rounded container
     gets the container's radius minus its inset, so the curves run parallel; inside a pill
     that makes the tile a circle. Containers declare `--r` and `--pad` and the nested rule
     derives the tile's radius, in the mockup stylesheet and the web UI's copy of it alike.

## Milestone 15: action cards

Numbered from 195.

195. **A card is a stored offer, not a form the master fills.** `ui.card(kind, params)` checks
     the kind against a fixed registry and the params against its schema, stores the card
     bound to the chat and operator of the message being triaged, and posts it; the master
     gets the card id and nothing else. There is no capability that submits a card, for the
     master or a worker. The operator's answers go straight to the handler and are never
     stored with the card (a token or recovery key stays out of the store).
196. **Each kind calls the handler its settings screen calls**: `set-setting` the settings
     request (so sensitive keys wait for the chat confirmation), `pause-node` the node pause,
     `sign-in-account` the account sign-in, `connect-telegram` Connect Telegram, `add-mcp` Add
     custom MCP, `add-node` the enrolment code, `restore-backup` the backup test. Restoring
     replaces a conductor's data and runs on a fresh machine (`fleetmind restore`), so the
     card checks that the newest backup opens with the recovery key, which is what can be done
     from a running conductor.
197. **Single use, 30 minutes, its operator and its chat.** A card is taken before its handler
     runs: a second press or a replay finds it used, and a refused or failed submission uses it
     up too (the master offers a new one). A press from a chat service counts only in the
     card's own chat; on the web the card opens by its id for its own operator. Every refusal
     is audited with its reason; a stranger's press gets no answer.
198. **Telegram shows what it can hold.** A card whose fields are a single choice (or none)
     becomes inline buttons; a card with text or secret fields posts its title and a link to
     the card on the web page. Web rendering of cards waits for its approved mockup; the data
     is at `GET /api/cards/<id>` and submissions at `POST /api/cards/<id>`.
205. **Full control is requested by the node and granted by the operator.** The installer only
     marks the machine (`full-control.json`) and installs the sudoers drop-in; the node reports
     it, and the conductor proposes the `full-control` policy once, through the same approval
     as any widening (5.10). A node cannot widen its own policy by claiming full control.
206. **The full-control template allows everything except secrets.** Every path (`/`),
     network, the bypass tier, every adapter the node reports, loops and skills; secrets stay
     behind grants and accounts stay those already allowed. Turning it off is narrowing, so it
     applies at once (the `personal` template with the same accounts) and the node removes the
     drop-in with the elevation it granted.
207. **The drop-in grants all of root without a password.** Narrower command lists break the
     agents' own installs and builds; the installer says so before it asks, and `--dry-run`
     shows it. Windows runs the node inside WSL, where the same drop-in applies.
208. **The theme is the operator's, not the fleet's.** `ui.theme` is not a setting with scopes
     and approvals: each operator's choice is one row in `operator_prefs`, saved at once from
     Settings > General (`POST /api/theme`) and audited as `web.theme`. The user-menu picker
     waits for its approved mockup; Settings > General already has the approved control.
209. **One tokens file.** Every colour lives in `web/tokens.css`; `style.css` and `app.css`
     only name tokens, and a test scans them. The browser's address-bar colour
     (`<meta name="theme-color">`, the manifest) is metadata, not a style, and stays as is.
     The current palette stays until the brand palette (docs/brand) is merged; adopting it is
     then a change to tokens.css only.
210. **The language is global, set per request.** `ui.language` is one global setting, so the
     catalogue keeps the current language in the module and the web server sets it before each
     request. A key a translation lacks shows in English; `missingKeys(lang)` lists them.
211. **The installer's dry run shows the service of either system.** Acceptance 30 (a) asks for
     the service unit on Linux and on macOS, so the dry run prints the launchd agent on macOS
     as it prints the systemd unit on Linux, from the same text the install writes.
     `FLEETMIND_OS=Linux|Darwin` picks the system for a dry run only, so one host tests both.
212. **Full control follows the operator's answer on the node.** The installer must write the
     sudoers drop-in during the install (the one elevation prompt), before the operator can
     approve the policy. So a refused `full-control` proposal, or `node full-control <node> off`
     while the node is offline, leaves the conductor in an `off` state for that node: every
     report of full control from it is answered with `node.fullControlOff` until the node
     reports it gone. A new `--full-control` install after that is stripped too until the node
     has reported once without it.
213. **OAuth discovery stays on HTTPS and on the issuer it asked for.** Metadata addresses come
     from the MCP server itself, so they get the same rule as the endpoints (HTTPS, or this
     machine) and no redirects; an authorization server whose metadata names another issuer is
     refused (RFC 8414 3.3). A sign-in that is started and abandoned does not touch the working
     grant: the new client and endpoints wait as `pending` until the callback lands. A token
     whose server names no lifetime is refreshed after an hour when a refresh token exists.
214. **Bounded inputs that need no sign-in.** At most 1000 passkey challenges at once (HTTP 429
     beyond); a request that carries no proxy identity at all is refused without an audit row;
     a remote MCP answer is read up to 8 MB; `tools/list` follows `nextCursor` up to 20 pages
     and 500 tools. Test connection replaces any secret value it sent with `[redacted]` in its
     error and audit row.
215. **Usage windows of one model do not hold an account back.** Claude Code's `seven_day` is
     `weekly`; `seven_day_<model>` is its own window, `weekly:<model>`, shown but left out of
     placement. A usage report without a reset time counts for a day, then reads `unknown`, so
     a full window with no reset cannot block an account for good.
216. **Backups: the mirror never writes onto the backup branch,** the failure notice compares
     with the last finished backup run (test restores and a run left `running` by a crash do
     not count), the recovery key prompt does not echo, and `restore` takes the plan's
     `--from` and `--at` as well as `--target` and `--archive`.
217. **Artifact capture reads only real files inside the worker's output directory.** The worker
     can write where `out/` lives, so the node refuses an `out/` that is a link, resolves each
     file's real path, requires it inside the real `out/`, and checks after opening that the
     path still names the opened file. A link planted anywhere in the tree is never followed.
218. **A committed transfer whose content is gone is received again.** A crash between moving
     the content into place and writing its metadata leaves a receiver marked committed with
     nothing behind it; the node now answers "not committed" there, so the source copy is never
     deleted against an empty destination.
219. **A worker writes notes and handoffs for its own project only.** A note naming another
     project is refused, so no worker can place text in another project's context pack.
220. **Under `metadataPrivate`, a stay-home artifact hides its name and hash too,** not only an
     artifact that holds a secret: PLAN 5.12 calls both restricted. The size stays visible.
221. **Moving the master: the old conductor retires only once nodes stop coming back.** A node
     that cannot reach the new URL returns when its handover runs out, after its reconnect
     backoff. The old conductor waits past the last handover plus `returnMs` (2 minutes, above
     the node's longest backoff) with no node connected before it retires; a node that comes
     back is unmarked and sent on again. The grace period never retires a conductor that still
     has a node connected: a stranded fleet is worse than a conductor that waits.
222. **A restart during a move is recovered from the store.** Before the switch the move rolls
     back and the target is told to drop its copy when it is next online; from the switch on
     the conductor starts frozen and only redirects nodes, so it never runs beside the new one.
     A move whose state reads `switching` after a crash stays frozen rather than rolling back:
     the target may already run, and two live conductors is the worse outcome.
223. **While frozen, the host CLI takes only `transfer`.** A change made then would be written to
     a store that has already been copied and is about to be deleted.
224. **The old conductor's signing key stays on the old machine.** The move bundle drops it from
     the vault copy and carries only the public key, which is all the target needs to re-sign
     policies. Backups still carry it, so a restore is the same conductor.
225. **A cancel after the target is told to start is too late.** The state turns `switching`
     before `conductor.start` is sent, so `transfer cancel` says so instead of promising a
     rollback that will not come.
226. **Refused writes are judged per target.** A content refusal is cleared only by the same
     item going out clean; an API write's item names its method and path. A route refusal
     (`rerouted`, `no_route`) stays per service, because the right write goes out through
     another connection.
227. **A tool's name is an identity marker only as the whole display name** (optionally with an
     address or " agent"/" bot"), so people named Devin, Cody or Gemini can commit.
228. **Not changed: the node does not compare a connection's label with the worker's account.**
     The conductor checks it against the account; the node checks against its own label. A
     second account check on the node would need the conductor's fallback rule for unlabelled
     accounts, and the gap needs the operator to grant a work connection to a personal account.
229. **The web UI takes the brand as published, before the brand PR merges.** The owner chose
     the logo and the teal accent; this branch is stacked on the brand branch. `tokens.css`
     copies the brand primitives value for value (a test compares them with
     `docs/brand/palette.css`) and maps the UI's own token names onto them, so `style.css` did
     not change. Geologica replaces Inter; the favicon is the brand favicon and the app icons
     are drawn from the mark by `scripts/make-icons.mjs` (rounded and maskable). The master's
     avatar is a circle on the teal and nodes no longer draw the teal accent, which the brand
     keeps for the mind. The address-bar colour follows the light and dark page background.
230. **Relicensed to AGPL-3.0-only with dual licensing** (owner decision). The copyright holder
     also sells a commercial license (`COMMERCIAL.md`, no prices). Outside contributions need
     the individual CLA (`CLA.md`), which grants the right to relicense and promises the code
     stays available under an OSI-approved license. The repo stays private until the owner
     makes it public.
231. **The CLA is a ticked box in the pull request, checked by our own workflow, not a bot.**
     A CLA bot needs a signature store and a token; the box needs neither. `cla.yml` uses
     `pull_request_target` and checks out the base commit only, so a pull request cannot edit
     the check that judges it, and no pull request code runs on the self-hosted runner. The
     body is passed through an environment variable, never pasted into the script. Members of
     the organisation and the dependency bot are exempt; plain collaborators are not, because
     only the organisation holds the copyright.
232. **Hosting a master on a customer's subscription needs a legal review first.** A hosted
     "Fleetmind Cloud" that runs a customer's Claude or ChatGPT subscription on our servers
     may conflict with the providers' terms. It stays on the roadmap only; before any launch
     the terms of each provider get a legal review. Section 8 (multi-user readiness) stays as
     written so the option stays open.
233. **The website is static files on Cloudflare Workers, released from `main`.** The domain is
     already on Cloudflare, so Workers static assets serve `site/` as is: no build step and no
     server code. A workflow on the self-hosted runners deploys when `site/` changes on `main`,
     the same release rule as the product; wrangler is pinned. `fleetmind.dev` and `www` are
     both custom domains of the one script. `.assetsignore` keeps the README, the config and the
     tests off the site. The docs page links the guides in the repository rather than copying
     them, so there is one text to keep current. The pages and assets are hand-written like the
     mockups and stay out of the formatter; the site test is linted.
234. **A node's claim that the conductor moved is checked against the old conductor's key.**
     A node reports `movedFrom` after a handover, and the conductor then takes the node's last
     instruction counter. It used to take any key other than its own, so a node could raise
     its counter to the limit, hide a tampered store and block its own removal. The receiving
     conductor now keeps the old signing key from the move package and takes the claim only
     for that key, once per node; any other claim is ignored and audited
     (`node.moveRefused`). A malformed instruction now resolves as `ok: false` instead of
     throwing, as the hub promises.
235. **Telegram answers the operator only in the chat they paired.** The operator was found
     by user id alone, so the same person writing in a group the bot is in was answered there,
     in front of the group, and their button presses counted there too. Messages and presses
     from any other chat now get no reply, as 5.16 says.
236. **A form's way back refuses backslashes.** Browsers read `/\host` as `//host`, another
     site; the `back` field now refuses a backslash anywhere.
237. **A node that moved keeps redialling the new conductor.** The node took its address once
     at start, so after a move any dropped connection went back to the retired conductor and
     failed its key check until the process restarted. Finishing the handover now switches the
     address the node redials.
238. **A passkey's counter never falls back to 0.** Once a passkey has counted, a sign-in that
     reports 0 is refused like any counter that does not grow (decision 148); only a passkey
     that has always reported 0 may keep doing so.
239. **The chat outbox backs off and tells refusals from outages.** A reply was given up after 8
     tries 2 s apart, so a few minutes of a chat service outage failed every queued reply. It
     now backs off up to five minutes and gives up after about an hour; a 4xx other than 429
     fails it at once (a blocked bot will not unblock), and a 429 waits as long as the service
     asks. While backing off, a new message or the sweep does not retry early, which keeps the
     order. A long message cut in parts may repeat its first parts on a retry; accepted.
240. **A Telegram update whose handler keeps failing is skipped after five deliveries.** It was
     retried forever, and every later message waited behind it. On the last delivery the
     handler is told so; a voice note that cannot be downloaded is then stored and the
     operator gets the usual "could not understand" reply, so nothing is dropped silently.
241. **A worker event is acknowledged only once it is stored.** The ack went out even when the
     transaction failed. Acks are cumulative, so a later event's ack still drops a failed one
     on the node; a retry queue per worker would close that and is left until storing is seen
     to fail for passing reasons.
242. **A node's reconnect backoff starts over only after a session that lasted.** A session
     dropped right after its handshake (a flapping link, two agents with one identity) reset
     the backoff, so the pair reconnected about once a second forever. "Lasted" is the backoff
     ceiling (`reconnectMaxMs`), so no new setting.
243. **"Its node went offline" is said once per worker.** It was said on every drop of a
     flapping link.
244. **Indexes for the queries that run per message or per sweep:** `events(ts)`,
     `chat_messages(chat_ref, received_at)`, `workers(account_id)`. A test checks the query
     plans.
245. **Ending a session kills what it left in its process group.** The group was signalled only
     while its leader ran, so a server or `&` job a turn started outlived the worker and its
     deleted directory. A detached `setsid` process still escapes; the sandbox is the boundary
     for that.
246. **Context git commits time out after 15 s.** They run on the conductor's only thread.
247. **A failed scheduled backup is tried again an hour later**, not the next day.
248. **A message the master was handling through three crashes is handled in a thread.** It
     went back to the front of the queue on every crash, so a message that crashes the master
     kept it down. Other messages in flight at the same crashes may take the same path; they are
     still answered.
249. **A node frame whose handler throws is logged, not fatal.** It escaped the socket callback
     and stopped the conductor, and the node sent it again on reconnect.
250. **A growing output file is copied once it stopped changing for a scan**, or when the job
     ends. It was copied and hashed in full on every scan while it grew.
251. **The node's local audit record rotates at 10 MB and keeps five rotated files.** It grew
     without bound. The hash chain runs on across files; the oldest file is dropped, so the
     node keeps about 60 MB of history. The conductor's audit table is the full record.
252. **An output file is kept only within the node's disk cap and free-space reserve.** Capture
     used to copy any size, so a large output could fill the disk twice (in `out/` and in the
     artifact store). A file over the budget, or one that grows past it while it is copied,
     stays in the worker's `out/` only and is recorded as `artifact.over_cap` on the node.
253. **A node with no working sandbox says why in its log at start.** On Ubuntu 23.10 and later
     AppArmor blocks unprivileged user namespaces, so bubblewrap fails even when installed and
     `sandbox: auto` fell back to none with no sign but the node's report. The probe now keeps
     the reason (not installed, blocked by AppArmor, other) and the node logs a warning with it;
     INSTALL.md gives the AppArmor profile that lets bubblewrap work. The installer does not
     write the profile: it changes host security policy, and needs root the plain install has not.
254. **Integration tests give their nodes fixed host metrics.** The node agent takes an optional
     `metrics` reader (default: the host's real numbers). The test harness passes 8 GB free of
     16 GB, because on a busy machine the real free memory fell under the `claude-code`
     adapter's 1 GB minimum and placement refused those tests' jobs at random. Placement by
     memory keeps its own unit tests; one transport test still reports the real numbers.
255. **Backup archives and move bundles are binary (format 2); format 1 is still read.** Format
     1 put every file in base64 inside JSON, and the archive put that bundle in base64 again
     inside JSON, so the strings hit the runtime's longest string near a 300 MB store and the
     backup, the restore and moving the master all failed from there. Worker events are kept
     with no retention, so a busy install gets there. Format 2 is a JSON line of metadata and
     sizes followed by raw bytes, sealed as bytes; nothing goes through a string. Memory still
     holds the store about three times over; streaming to the target is left until a store that
     large is seen.
256. **The web UI takes the clean stylesheet as is, with its app roles moved into the tokens.**
     `web/style.css` is `docs/mockups-clean/style.css` plus `x-usage.css`; the role block that
     maps app names (`--bg`, `--surface`, `--hover`...) to brand tokens, and the few colour
     values the mockup wrote inline (hover tint, shadows, the switch knob), live in
     `web/tokens.css`, so the rule "no colour outside the tokens file" still holds. The tokens
     file now carries the whole brand palette, semantic tokens included. Machines are one
     neutral tile (`av--node`) and the master the teal circle (`av--master`); the per-node
     accents are gone. A task's state is a dot and a word, so avatars no longer carry it. The
     clean set predates the Connections page of milestone 12; the app keeps that page and its
     section name.
257. **Usage history is one daily peak per account and window.** The meter needs only the
     newest report (decision 200); the account page's "last 7 days" and "earlier weeks" need a
     history, so each report with a number also keeps the day's highest value
     (`account_usage_days`, UTC days). Weeks on the page are the seven days before today and
     the three seven-day spans before that, not calendar weeks, which needs no week-start
     setting. The page's note about the scheduler names the soft and hard caps
     (`limits.usageSoftPercent`, `usageHardPercent`) rather than the mockup's fixed 90 %. The
     mockup's "Read usage now" and "Move waiting tasks" buttons are not built: usage arrives
     with each worker's events and placement already moves new work.

258. **On an install with no chat service paired, the web chat confirms sensitive settings.** The
     rule that a sensitive key is confirmed in the chat exists so a web session alone cannot
     change one. With no chat service there is no other chat: the web chat is where decision
     167 sends every question, yet its card refused the button while a typed `/approve` was
     accepted, so on such an install some keys could only be changed in `config.yaml`. Now
     the web chat confirms them (button or command) exactly when every operator is on the web
     surface; once a chat service is paired, neither the button nor a typed `/approve` in the
     web chat confirms one. The host CLI still cannot, as before.
259. **A backup run left `running` is settled.** A conductor that stops during a backup, and
     every restored store (its snapshot is taken inside the run that made it), kept a run
     marked `running` for good, so `backup status` said "Last success: never. Last run:
     running." after a restore. At start the conductor marks such runs failed ("stopped with
     the conductor"); `fleetmind restore` marks the run that made the archive as its success.
260. **The conductor bundle drops Node's `punycode` deprecation warning.** grammy's `node-fetch`
     loads the built-in module, and Node warns on every start of a bundle that is not inside
     `node_modules`, in the operator's terminal and in the master's log. The bundle's banner
     filters warning `DEP0040` only. The Docker image also serves the web page (`web.bind`
     `0.0.0.0:8788` inside the container, published on the host's loopback like port 8787).
261. **The sidebar usage meter is closed by default and opens as one `<details>`.** The owner
     asked for the meter not to take space under the chat list. The summary row shows the
     tightest window of any account, its level dot and its percent, so a near limit still shows
     when closed. A `<details>` element opens and closes without script; the script only keeps
     every meter on the page in step and saves the choice per operator in `operator_prefs`
     (`usage_open`), like the theme, so it follows the operator to another device. The bottom
     "Jump to" row is gone: the top search field covers chats, projects and nodes, and Command K
     (Control K) focuses it rather than opening a separate palette.
262. **The Docker image builds, links its web page through the loopback and carries git.** Run
     for the first time, `docker build` failed: better-sqlite3 13.2.0 has no prebuilt binary
     and node-gyp found no Python or compiler. The build stage installs `python3 make g++`; the
     runtime stage stays without them. Inside the container the page binds `0.0.0.0:8788`, so
     sign-in links pointed at `http://0.0.0.0:8788` and the host check refused the browser's
     `127.0.0.1:8788` with 421. A wildcard bind is now linked and checked as `127.0.0.1`
     (`localUrl` in `web.ts`); a proxy still goes through `web.publicUrl`. The runtime image
     adds `git`, `openssh-client` and `ca-certificates`, without which the context store had no
     history and the git backup target could not run. INSTALL.md names the build tools a
     conductor without Docker needs.
263. **The installer and `uninstall` find the user's systemd on their own.** Run as real user
     units on a Linux host, install, restart and uninstall worked; but a shell opened with `su`
     or `sudo -u` has no `XDG_RUNTIME_DIR`, so `systemctl --user` failed after enrolment (a
     node enrolled with no service) and `uninstall` removed the unit file while the agent kept
     running. Both now default `XDG_RUNTIME_DIR` to `/run/user/<uid>` when that directory
     exists. The hint to run `loginctl enable-linger` is printed only when linger is off.
264. **The admin socket quotes each host argument the way the command layer unquotes it.** It
     used JSON quoting, and the command layer only removes a backslash, so a multi-line task
     typed on the host (`fleetmind run '<line one>\n<line two>'`) reached the worker as one line
     with an `n` where the newline was. Each argument that is not a plain word is now wrapped
     in double quotes with only `\` and `"` escaped (`admin.ts`, `admin.test.ts`).
265. **A new connection that names no account or no node says that no worker gets it.** Empty
     still means none (decision 110), the safer reading; the reply of `connection add` and of
     the Add MCP card now says so and gives the `connection set` line. The Add MCP card asks
     for the accounts and nodes too (comma-separated), so a card alone can make a usable
     connection once a node policy lists it.
266. **A node hands itself over only to a new conductor that serves.** On `conductor.start` the
     target node used to spawn `fleetmind serve` in the background and answer at once. Found in
     a run with real processes: a new conductor that died at start (its port in use) still got
     every node handed over, and the old one stayed frozen in `redirecting`, so nothing served
     and `transfer cancel` was already too late. The node now waits for the new conductor's
     `/healthz` at its `listen` address (30 s, `startWaitMs`), stops it and refuses with the
     last line of its log when it does not answer, and the old conductor rolls the move back
     (`move.test.ts`, "a new conductor that does not come up rolls the move back"). Not
     changed: a conductor that serves but whose public URL the nodes cannot reach still
     strands the move in `redirecting` until the grace period, as the plan designs it.
267. **A speech provider that scores no word is never sure of the words that flip a meaning.**
     An OpenAI-style transcription endpoint gives word timings without a confidence, and a
     whisper command may print plain text, so the confirmation of PLAN 5.23 never fired with
     them. With no score at all, every number and negation in the transcript is treated as
     unsure and asked about (one line, reply yes); other words are not, so a voice note without
     numbers or negations still runs at once. With scores, nothing changes.
268. **The question about an unsure voice message waits ten minutes.** A yes after that does not
     run the old transcript, and a newer unsure voice message drops the unanswered one instead
     of leaving it waiting forever.
269. **A dictated command that carries a credential is stored and echoed without it**, by the
     same rule as a typed one, and `account code` joins `account token`, `account rotate` and
     `secret set` as a sensitive command: the pasted sign-in code is removed from the chat
     where the surface can, and stored as `[removed]`.
270. **A code the node never received may be sent again.** The one-code-per-sign-in rule now
     counts only a code the node took; an instruction that failed (node offline, timeout)
     frees the slot. The node keeps refusing a second code it did take.
271. **A card whose answers fail the input check stays open.** Only a schema error, raised
     before the handler changes anything, gives the card back; any other failure still spends
     it, so single use holds for everything that acted.
272. **Usage reports from a worker are bounded.** Per-model windows (`weekly:opus`) are accepted,
     as the Claude Code adapter names them; a reset time is believed up to 40 days ahead (also
     for `limit_hit`); one node keeps at most 16 windows per account, new names past that are
     dropped. Not changed: the enrolment code an Add node card returns stays in the card's
     result, as `node add` already shows it in the chat; it is single use and short-lived.
273. **A git remote or branch for backups or the notes mirror cannot start with `-`**, so git
     never reads it as an option. Both settings were already operator-only.
274. **A loop registers its project when it starts, as a spawn does.** A project row was made
     only when a worker spawned, so a loop that waited from the start (paused, backing off, or
     waiting for approval) named a project with no page: the Work panel linked it to a 404. The
     plan is silent on when a project comes into being; `Loops.start` now calls
     `Projects.ensure` once its other checks pass, and an invalid name refuses the loop with
     `bad_project`. A loop's note says "paused by the operator" rather than the operator's
     internal id.
275. **A default model or effort that may not run is passed over, never refused.** Project,
     node and account defaults are wishes, not choices: when the node policy or the account
     leaves one out, the next level applies, down to the provider's default. Only a model chosen
     in the chat (or by the master for a task) is refused. Model and effort are resolved each on
     its own, so a node may set the model and the account the effort.
276. **Node and project defaults are settings; account defaults live on the account.** The
     settings system already has node and project scopes, audit and the form, so
     `workers.model` and `workers.effort` are settings with only those scopes (a global value
     would sit between node and account and blur the order the owner gave). Settings have no
     account scope, so `defaultModel` and `defaultEffort` sit in the account's caps, set by the
     operator directly (no approval: the model cannot widen what the account may do).
277. **The master's model and effort are one global setting each, checked against the
     master's account.** Every surface (header menu, settings form, `model`, `set`, a card, the
     master's own proposal) goes through `Settings.request`, which asks the conductor whether
     the master's account offers the value. Empty means the account's default. The node policy
     does not apply: the master runs beside the conductor, not on a node.
278. **The header names the model the provider reported when none is set.** The Claude Code
     CLI names its model in its init message; the adapter passes it on the `done` event and the
     conductor keeps the master's last one in memory (after a restart, the header says
     "default model" until the next step). `claude-<family>-<n>-<n>` is shown as
     "<Family> <n>.<n>"; any other name is shown as it is.

279. **Durations take weeks, months and years; a month is 30 days and a year 365.** The file
     retention picker offers months and years, so `Duration` (and `ttl:` / `job+` retention)
     accepts `w`, `mo` and `y` besides `s`, `m`, `h` and `d`. Retention and grant times need no
     calendar, so fixed lengths are the simpler and safer reading. Existing values stay valid.
280. **One table says how each setting is offered** (`apps/conductor/src/setting-forms.ts`): its
     control (switch, choice, stepper, number and unit, retention, placement, time, hours,
     picker fed by real data, words) and, for each, a `read` from the compact configuration value
     and a `write` back to it. The web form, cards, chat and Telegram use the same table, and a
     test keeps it in step with `SETTINGS` and with the configuration loader. The configuration
     file keeps its compact forms; nothing in it changes shape.
281. **"No limit", "Off", "All" and "Use the default" remove the override.** The schema has no
     null for those keys, so picking them at a scope brings back the next scope's value. A
     project therefore cannot say "no limit" under a global limit; adding a null to the schema is
     the upgrade when that is needed.
282. **In a chat, `set <key>` alone puts the setting on a card.** A single choice (switch,
     options, small numbers, languages, nodes, models, efforts) shows as buttons, four to a row in
     Telegram; a value with a unit, two times or a whole form opens the card on the web. A button
     whose value would not fit Telegram's 64 bytes of button data carries its place in the list.
283. **One Connections section replaces Chat surfaces and Connectors** (approved clean mockups
     `settings-connections*.html`). `/settings/surfaces` and `/settings/connectors` still open it,
     for links sent before. Telegram's own settings (paired chats, test message, voice replies,
     topics, disconnect) live on `/settings/connections/telegram`; with the token from the
     environment that page has no Disconnect and says to change it there. A refused `getMe`
     tells the operator how to get a good token from BotFather. "Browse built-in" is left out:
     there is no catalogue of built-in connectors to browse yet.
284. **Add custom MCP from the web.** The service a custom server reaches is its name (the form
     has no separate service field). A remote server starts allowed on every active node (the
     node policy must still list it), a local one on the node it runs on, and every account is
     ticked; projects default to none ticked, which means every project. A header or variable
     value is a vault secret picked by name; "New secret…" stores a value with
     `POST /api/vault/secrets`, as `secret set` does in the chat (file vault only, audited by
     name, refused when the name exists). Scope is changed with
     `POST /api/connections/<id>/scope`, through the same `Connections.update` as the chat.
     After an OAuth callback the page opens the connection with `?connected=1&test=1`, so the
     tools are listed at once.
285. **Pair another Telegram chat from the web.** `POST /api/surfaces/telegram/pair` makes a new
     single-use `/start` link for the connected bot (audited); `GET /api/surfaces/telegram`
     reports `pairingOpen`, which the Connect Telegram dialog waits on.
286. **The web chat shows a transcript inside the voice message and a card's result inside the
     card.** The conductor still posts "Heard: …" and the card's result as messages (Telegram
     needs them); the web page hides those two kinds and shows the same text in place. The
     question about an unsure word is a card with Yes and No, which send "yes" or "no" as a
     message, so the existing confirmation rule applies unchanged. The voice bubble does not
     show the recording's length: the server does not keep it (shortcut, add it to the voice
     metadata if wanted).
287. **Action card styles are `.actcard`**, not the mockup's `.acard`, which the web UI already
     uses for artifact cards. A card also opens on `/cards/<id>`, the link a chat service sends
     for fields it cannot hold, only for the operator it was made for.
288. **A task that moves off a paused node keeps the model and effort chosen in its chat.**
     Only a part the operator (or the master) picked shows `chat` as its source and goes into
     the moved thread's request; a part that came from a default is resolved again on the new
     node, so a project, node or account default there applies. Changing only the effort of a
     running task leaves its model's source as it was, so the header still says "from node
     alpha" (and the other way round).
289. **A card whose handler changes nothing when it refuses stays open** (extends 271). A card
     kind may say so: `set-setting` (the settings handler checks the value before it writes),
     `connect-telegram` (connecting the same bot again repeats nothing harmful) and
     `restore-backup` (a test restore only reads). A mistyped value, token or recovery key is
     then corrected on the same card. Every other kind still spends its card on any failure
     that reached the handler. The web page reloads a spent card to show its result.
290. **The Add MCP card picks accounts and nodes from what exists**, all ticked, as the Add
     custom MCP screen does, instead of comma-separated text; a name not on the list is
     refused and the card stays open. Sign-in defaults to None, as on the screen.
291. **A setting card is titled with the setting's plain-language name** from the message
     catalogue ("How long files are kept", "Default model for tasks on alpha"), not its key.
     The ten settings that had no name in the catalogue got one in English, Portuguese and
     Spanish.
292. **Settings › Models keeps the order the plan gives, so "Everywhere" is the provider's.** The
     approved mockup shows a picker for a default "everywhere"; acceptance 34(c) and decision 276
     keep `workers.model` off the global scope, so the row shows the provider's default and
     cannot be changed. "Master runs on" and "Agent program" are shown the same way, read-only
     and "Set at install": changing the master's account or program means restarting it with
     other credentials, which the plan does not ask for. Models are listed by name without a
     "most capable" or "fastest" line, since no provider reports one.
293. **The Models page asks the scheduler, not a copy of it.** "Which model would a task use?"
     calls the same `Workers.defaults` a new task is placed with, so the page and the task
     cannot disagree; a level that names a model the computer or account cannot run is shown
     as passed over. A computer's picker lists the models any account offers that the
     computer's policy allows; a project's lists what any account offers.
294. **One form saves the whole Models page.** Each row posts `<row>:model` and
     `<row>:effort` (`master`, `account:<id>`, `node:<label>`, `project:<id>`) to
     `/api/models`, which changes only what differs, through the same `Settings.request` and
     `Accounts.setDefaults` as the chat, so the refusals and the audit are the same. "Use the
     default" posts `clear=<row>`. It works without the page script; with it, the save bar and
     a row's effort picker appear once something changes.
295. **A settings row posts the parts of its control, and the server makes the compact form.**
     The page script sends `{ key, form }` (a mode, a number, a unit, two times, a list), and
     `/api/settings` turns it into the configuration value with the same `write` the chat and
     Telegram use, so the page knows no format and a test maps every control both ways. A
     choice of "No limit", "Automatic", "Off" or "Use the default" removes the override.
296. **Four values of the clean settings mockups became live settings**: `web.linkTtlMinutes`
     (5, 15, 30 or 60 minutes), `voice.confirmBelow` (Rarely, Sometimes, Often as 0.3, 0.5 and
     0.7), `workers.defaultTtlSeconds` and `workers.maxTtlSeconds` (a number and a unit, kept as
     seconds). The other install-time values the mockups show under Advanced (addresses, log
     level, local speech programs, placement weights, memory and CPU per task) stay in the
     configuration file for now: making each live means changing what reads it, and none is a
     day-to-day choice.
297. **The settings sections follow the clean mockups** (General, Models, Work and limits,
     Loops, Files, Notifications, Voice, Connections, Skills, Backups, Security, AI mentions,
     Projects, Computers, Accounts), with no Global / per node / per project switch: a
     project's and a computer's own page show the overrides the mockup names first and every
     other override under Advanced. A row no longer shows its configuration key; the search
     still finds a setting by key.
298. **Loop limits stay one row** ("Loop tasks and hours", tasks per day and the hours as two
     lines) because they are one setting, `continuous.budget`; the mockup's two rows would save
     one value twice.
299. **The operator's browser is reached through the Playwright MCP Bridge extension with its
     token** (milestone 22). Chrome's own auto-connect (`chrome-devtools-mcp --autoConnect`,
     Chrome 144+) asks the person to allow every debugging session, which breaks "set up once";
     the extension's token skips that dialog by design and is tied to one browser profile. The
     token is a credential: it stays on the node (`browser.json`, mode 0600), is read when a
     worker starts and lives only in the browser server's environment; it is never in a frame.
     The server is `npx -y @playwright/mcp@latest --extension` with its npm cache in the node's
     state directory; workers get it only where the node policy lists `browser`.
300. **Never sleeping is the default of every install, not part of full control** (owner,
     2026-12-02: set a machine up once). `--never-sleep` is gone; `--allow-sleep` opts out and is
     remembered on the node, so its check does not report sleep. On a server the sleep targets
     are masked too: harmless, and one rule for every machine.
301. **Readiness is checked at start and on every reconnection, not on every metrics frame.** The
     checks run a few short commands (`systemctl`, `pmset`, `powercfg.exe`, `sudo -n true`);
     running them every few seconds would fill the system log with sudo lines. `/node_ready`
     checks again on demand. The installer runs the fix after the service starts and restarts
     the service, so the first report already shows the fixed machine.
302. **One message per node and item, again only after a fix and a new break.** The conductor
     keeps a `readiness:<node>:<item>` key; a report with the item `ok` clears it. An item is
     sent to the operator only when its fix needs a person (no passwordless sudo, or the browser
     token); what a remote `fix` can do is listed by `/node_ready` instead. The push names the
     machine only; the chat message has the detail.
303. **WSL starts at Windows logon, not at boot.** A task at boot would run as SYSTEM, which
     cannot start the user's WSL distribution; the logon task (`schtasks /SC ONLOGON`, no admin
     needed) keeps `wsl.exe --exec sleep infinity` running so the distribution and its systemd
     stay up. Automatic Windows login is the operator's choice and is documented. Windows checks
     read the hex values of `powercfg /query`, so a Windows in another language still answers;
     when they cannot be read the item is `unknown`.
304. **`operator.needs` is a worker capability, deduplicated per worker and text.** A worker that
     meets a passkey, a two-factor tap or a CAPTCHA says so in one line; the operator gets one
     chat message (with the line) and one push (without it, the lock screen is not private)
     that opens the task chat. Asking again with the same line answers "already told", so a
     retry loop cannot flood the phone. The master has no such capability: it talks to the
     operator in the chat.
305. **The browser server runs with the machine's home and desktop session, and the browser item
     counts only where the policy allows it.** Every other gateway server gets a scratch `HOME`
     and no display; Playwright MCP in extension mode starts the operator's Chrome, which finds
     its profile (with the extension and the sign-ins) from `HOME` and needs the desktop session
     on Linux, so this one server gets the real home and the four desktop variables, nothing
     else of the node's environment. A node whose policy does not list `browser` reports the
     item as `ok` ("not needed"), so a server without a desktop never sends a "needs you" message.
     `ready --dry-run` quotes its lines so each one pastes into a shell as the same arguments.
306. **A setting card offers the usual values as buttons and the whole control on the web.**
     For a setting that is not a single choice (a number and a unit, a retention, a time, quiet
     hours, a placement), the chat and Telegram show "Use the default" and a few usual values as
     buttons (for example "Keep forever" and "Delete 30 days after it is made"), plus a link to
     the same card on the web, which holds the settings screen's own control for any other
     value. A form of several parts (loop budget, backups kept, git identity, backup target,
     lists) has no buttons and opens on the web. The card's text field for these settings is
     gone: the web card posts the control's parts and the server makes the compact form, as a
     settings row does. Multi-step button flows in Telegram were left out: more state for a
     choice the web card already makes in one step.
307. **The readiness check runs its commands without blocking the node.** Each check runs
     `systemctl`, `loginctl`, `sudo -n`, `pmset`, or on WSL `powercfg.exe` and `schtasks.exe`,
     which cross into Windows and can take seconds each; a remote fix runs up to a dozen of them.
     Run synchronously, they stopped the node's event loop long enough to miss the conductor's
     pings (one every 10 seconds) and drop the connection in the middle of the fix. The probe now
     spawns each command asynchronously (still 10 seconds at most each). On a new connection
     the node sends its metrics with the last readiness it knew at once, and again when the
     fresh check ends.

308. **Stopping the chat waits for a message in flight.** `Chat.stop()` returned while a send was
     still awaiting the chat service, and the conductor then closed its store, so the send's
     "sent" or "retry" write threw an unhandled rejection (seen in the test suite as an error
     after `setting-forms.test.ts`). The send loop now runs as one tracked promise that `stop()`
     awaits; every send already has its own timeout, so shutdown stays bounded. Cutting the
     send short was the alternative; it would leave the row as "may have been sent".

309. **Clearing the master's model means its account's default.** With `master.model` in the
     configuration file, "Use the default" (Models page, `model` command, Telegram) removed the
     override and the configuration's value came straight back, so the master could never
     return to its account's default. Clearing `master.model` or `master.effort` now stores an
     empty value when the configuration names one (empty already means "the account's
     default"); with nothing in the file it stays a plain unset.

310. **A removed computer keeps its project pins.** Dropping the pins on removal was the
     alternative, but a project pinned only to that computer would then run on any computer,
     a silent widening. The pin stays (the project waits until the operator changes it), and
     unpinning finds the removed computer by the label it got on removal; the project page's
     save applies all its pin changes in one transaction.

311. **Pickers keep a stored value they no longer offer.** A model a policy now forbids, or a
     unit the row does not list (`2w` set in the chat for a row offering minutes, hours and
     days), stays in its picker and selected, so saving the page does not change it. The
     Models page also checks every row before writing any, and offers no model for the master
     when no master account is set (every choice would be refused).

312. **`operator.needs` sends at most one push per worker every five minutes.** The same ask was
     already sent once, but a looping worker that words it differently each time could buzz the
     operator's phone without end. A second ask inside the five minutes gets "not told again
     yet; wait" and no message; after that a new ask is sent as usual. Five minutes leaves room
     for a second real step (a passkey after a password) without letting a task flood the phone.

313. **A card button names a long value by a digest of it, not by its place in the list.** The
     options of a card are read again when the button is pressed, and nodes are listed by label,
     so a computer enrolled between the card and the press shifted every place: "Move to
     z-computer" could set another computer. A value longer than 30 characters, or with a
     character the press does not read back (a space, `@`, `/`), now goes as `#` and 16
     characters of its SHA-256; a press whose value is gone is refused as a missing answer.

314. **`@types/node` stays on the major of the oldest supported Node release.** `engines` asks for
     Node 22.12 or later; the types of a newer major (26) describe functions Node 22 does not
     have, and the type check would let code call them and fail only at run time on Node 22.
     Dependabot ignores major updates of `@types/node`; minor and patch updates still come. Raise
     the major together with `engines`. TypeScript 7 passed the type check and the build here.

315. **TypeScript 7.** The type check runs on TypeScript 7.0.2 (the native compiler, about ten
     times faster here). The repository uses no TypeScript compiler API, only `tsc`, so nothing
     else changes; the built declarations differ only in the order of union members. Taken over
     from Dependabot's pull request, which predates the `@types/node` pin of decision 314.

316. **The settings table of PLAN 5.16 is checked against the settings registry.** Acceptance 21
     asks that the docs match behaviour; nine settings had been added in later milestones
     without a row. A test now fails when a registry setting has no row, or a row names a key
     the conductor rejects; the rows that are not registry settings (config file only, per
     operator, the paired Telegram chats of decision 146) are listed in the test with a reason.

317. **Name tables have no prototype.** The settings registry, the setting forms and the card
     kinds are looked up by a name an operator types or the master sends. As plain objects,
     `constructor` or `toString` found a built-in function: `/set constructor 1` and a card of kind
     `constructor` failed with a JavaScript error instead of "there is no setting named …", and
     the task history answered `?status=toString` with a 500. The three tables are now created
     without a prototype and the status filter checks its own keys.

318. **A move copy that fails its checks is removed from the target.** `transfer-receive` wrote
     the vault key and the store before checking them; a failed check left them, and the node
     then refused every later move with "a conductor already keeps its data on this machine".
     The directory must be empty, is removed on any failure (as a restore does), and
     `received.json` is written right after unpacking, so a receive killed by its timeout is
     still the move's to discard.

319. **A lost answer to `conductor.start` does not roll back.** A timeout or a dropped node is
     not a refusal: the new conductor may be running. The move stays frozen and redirects, as
     after a restart (decision 222), with "did not confirm the start" in its status; only a
     refusal (`start_failed`, `not_received`) rolls back. A started conductor drops
     `received.json`, so a late discard leaves it alone. The grace period retires the old
     conductor only once the new one is known to run: its start was confirmed, or a node moved
     and stayed there.

320. **No scheduled backup while the master moves.** The store is copied, and the new conductor
     backs up to the same target on the same schedule; an archive from the frozen one would sort
     newest and a restore would land before the move.

321. **One move at a time, also when two are asked at once.** The check on the target is awaited
     before the move is stored; a flag now covers that gap.

322. **A path target syncs its archives to disk.** The file and the directory are synced around
     the rename, so after a power cut the newest name is never an empty archive that retention
     would keep in place of a good one.

323. **A test restore unpacks into the data directory.** It held the vault key and the store in
     plain form under the shared temporary directory; a crash left them there. It now uses
     `backup-test-*` in the data directory (which moves and backups leave out), swept when the
     conductor starts.

324. **Only queue reads that fail in a row pause a loop.** A loop whose issue list could not be
     read added to the same counter as failed iterations, and a read that worked never cleared
     it: an idle loop on a flaky network paused after three failures spread over days. Failed
     reads now have their own count, cleared by any read that works. It is kept in memory: a
     restart starts it again, which costs at most a few more tries.

325. **A window of hours must start and end at different times.** `continuous.budget.hours`
     with `from` equal to `to` never opened, so a loop backed off for good with no error; the
     same value for `notifications.quietHours` silently meant no quiet hours. Both are refused
     when set.

326. **The outbox backs off per chat surface.** A send that failed put the whole outbox on hold,
     and the oldest message was tried first, so with Telegram down the web chat got no reply for
     up to an hour of retries. Each surface now waits on its own; the order within a surface is
     kept.

327. **The conductor keeps listening for errors from the master process.** A send on an IPC
     channel that has just closed emits an `error` event; the handler was registered once, so a
     second one before the exit ended the conductor. The exit that follows still re-queues the
     messages in flight.

328. **A thread's reports are keyed by its run.** The outbox sends a key once; "waiting to start"
     and "done so far, still open" used one key per thread, so a thread that resumed and had to
     wait on the operator again said nothing the second time. Those keys, and "started", now
     carry the run (the worker), which stays the same when a step is replayed after a restart.
329. **The built-in context store reads a note's tags.** `context.mapping` rules by tag only
     worked for providers that report tags; the file store ignored the `tags` field of the front
     matter, so a note the operator mapped to `work` by tag kept its own label and was readable
     under that one. The store now reads `tags` on one line (`a, b`, `[a, b]` or quoted), keeps
     them in the index (`context_notes.tags_json`), and migration 025 has every file indexed
     again at the next start. Agents cannot set tags: a capture writes fixed fields only.

330. **Every worker is told that files in `./out` are kept as artifacts.** The node watched each
     worker's `out` directory, but nothing told the worker about it, so on a real run with a
     real agent a report written "in the working directory" was deleted with the job and never
     registered. The instructions now say where kept files go; the registry is unchanged.

331. **`status` says when the master's account cannot power it.** The master process can be up
     while its account cannot run it (pinned to a node, revoked); `status` said "ready" and every
     request fell through to a plain thread. It now says "cannot answer" with the reason.

332. **Deciding a request by its id closes its card.** A sensitive setting confirmed with
     `approve <id>` in the chat was applied, yet its card stayed on the Waiting page with Allow
     and Deny. Any decision by reference now closes the open approvals of that request.

333. **`--help` on a command shows its help and runs nothing.** Commands ignored flags they do not
     know, so `backup init --help` replaced the recovery key. Help is the safer reading of a
     question mark than the command itself.

334. **A path backup target is created one directory at a time.** Node 22's recursive `mkdir`
     never returns for a path under `/proc`, and it ran on the conductor's only thread: one bad
     target froze the chat, the CLI and the web page until the process was killed. Creating each
     level on its own fails at once with the system's error. A run the conductor was stopped
     during no longer starts a failure streak (it was never told), so the next real failure is
     told; its left-over store snapshot is removed when the conductor starts.

335. **A remote sign-in's link, and how it ended, go to the chat.** `account login` said "the
     link to open comes next", but the link only showed on the web account page, so an operator
     on Telegram never got it. The node's link, then "signed in" or the reason it failed, are now
     chat messages to the operator, once each per sign-in.
336. **A node drops transfers that ended while it was away.** The conductor could not tell an
     offline destination that a transfer was cancelled or expired, and the node kept the partial
     file and counted it as busy, so two such transfers refused every later one (`transfer_busy`).
     On reconnect the conductor now cancels, on that node, each transfer it reports that is no
     longer active. A committed move does not expire: it only waits for its source to come back
     and delete its copy, however long that takes.
337. **Revoking a token gives up the account's `lost` workers.** A worker whose node was away at
     revocation came back `running` with the old token. It is now abandoned at once, so the
     node's return stops it. Taking a node from an account (`account nodes`, or an approved
     proposal) stops the account's workers on that node, as a policy change already did. A
     rotation that fails on one node is audited (`credential.push_failed`) and still reaches the
     others. A sensitive command is recognised however it is spelled (`/account@Bot token`, two
     spaces), parsed like the command itself, so its value is never stored.
338. **An approval is checked against the state it is applied to.** A proposal stores the whole
     new policy (or account binding) and the risks against the state it was made from. Approved
     after that state changed, it would have undone the change made meanwhile, with risks the
     operator was never shown (a tier the operator had just removed came back). It is now refused
     as stale (`policy.stale`), and the operator asks again. An access request approved after the
     node policy narrowed grants nothing (`outside_node_policy`).
339. **What the master writes into a chat is never an operator command.** `nodes.chat.send`
     delivers a message for the operator, so `/approve <id>` written there ran as the operator and
     let the master decide its own proposal. A message that carries `via` now skips the command
     layer and reaches the node's agent as text.
340. **One question per thing, and three at most per worker.** (Workers only: the master still
     gets at once what the policy lets it hand out.) A worker repeating an access
     request got a new approval, chat message and push each time. The same pending request is
     answered with its id; a fourth different one while three wait is refused and audited
     (`too_many_pending`).
341. **Turning full control off never widens.** It applied the `personal` template whatever the
     node had, so on a node with `deny-all` or a narrow policy it opened network, the edit tier and
     credential residency without an approval. The `personal` template (with the node's own
     adapters) applies only when it allows nothing new; otherwise the current policy stays, with
     its tier capped at `edit` and `/` removed. This refines decision 206.
342. **Pinning needs a node-login account on every route.** A proposal checked it, the host CLI's
     `account nodes --pin` did not, and a pinned vault-token account would keep its credential on
     the conductor (acceptance 5c). `Accounts.setBinding` checks it now.
343. **A lost worker past its time to live is given up.** A worker whose node went away stayed
     `lost` for good if the node never came back, and its thread stayed running with it. The node
     ends a worker at its time to live on its own, connected or not, so after that time (and the
     sweep's grace) the conductor gives it up: its task fails and the thread says why. If the node
     returns with it after all, reconciliation stops it there.
344. **A worker the conductor failed is stopped on its node.** A task the node refused (or a start
     or task whose answer timed out) failed the worker in the store only, so the node kept an idle
     worker, or a running one, until its time to live. The conductor now sends a stop with the
     failure, and a worker that still reports events after being failed is told once more.
     A graceful `stop` is left alone: its worker may still write its handoff.
345. **A stop while the node is away holds.** Stopping a `lost` worker (`/stop` on its thread, a
     loop stop, a revoked credential) did nothing, and the node's return reattached it, so a
     stopped thread's job went on. The stop now gives the worker up; reconciliation stops it on
     the node when it comes back.
346. **Every `gh` write is seen, whatever form its options take.** The `gh` wrapper found the
     subcommand as the second word and the text only in a few exact options, so
     `gh pr -R owner/repo create`, `--field=body=...`, `-bText`, `-F body=@file`, and commands
     such as `pr merge --body`, `pr close --comment` or `repo edit --description` went out
     unchecked. A write is now found by its subcommand anywhere after the command (and, for
     `gh api`, by any field, input or method option in any form), and the gate checks every
     argument plus the files the command reads its text from. Reads are still not checked, so a
     search for a phrase is never refused.
347. **A git alias that pushes passes the gate too.** The `git` wrapper sent only a command line
     with the word `push` to the gate, so `git config alias.publish push` then `git publish`
     pushed unchecked. Any alias, command-line configuration or other repository now takes the
     slow way, where a non-shell alias is followed to the command it runs; one that pushes, and
     `send-pack` or `http-push`, are refused with "use git push itself". A shell alias runs
     `git push` through the wrapper again.
348. **A push too big to check whole is refused, not cut.** The wrapper checked at most 500 new
     commits and 1 MB of added lines, silently skipping the rest. It now checks up to 500
     commits and 16 MB of messages and added lines, and refuses a larger push with how to push
     it in parts. The node's side holds the same limits.
349. **A classified connection needs a node of its class.** The node policy check let a `work`
     connection through on a node with no classification, so a work account allowed on such a
     node got the work connection there, against "a `work` connection is used only on work
     nodes" (5.15, acceptance 17b). The shared check now refuses a classified connection on any
     node whose policy does not carry the same classification, on the conductor and the node.
     An unclassified connection is unchanged.
350. **A request with no proxy identity is audited, once a minute.** With a trusted access proxy,
     a request that carried no identity at all was refused without an audit row, against
     acceptance 24c ("a missing header ... is refused and audited"). It is now audited, at most
     once a minute, so scanners and health checks cannot grow the audit log without bound.
351. **Spent sign-in links and ended web sessions are dropped after a day.** They were removed
     only when someone signed out, so the tables grew on an install nobody signs out of. The
     conductor's sweep now drops them a day after they end; the day keeps "This link expired"
     for a link opened late.
352. **The handshake checks the node's key when the node answers.** The conductor read the
     node's key when the hello arrived and kept it until the signed answer, up to ten seconds
     later. A node removed or re-keyed (`node rotate`) in between still got a session with the
     key it had before. The key is now read again when the answer arrives, so a removed node
     is refused and only the current key is accepted (acceptance 2, 5.3).
353. **Placement counts the memory of workers started in the last minute.** A node reports its
     free memory right after a spawn, before the new worker has used any, and then every 10 s,
     so back-to-back jobs all fit the same free memory and land on one node, against "never
     overcommit" (5.4). For each worker started in the last 60 s, the conductor now takes its
     adapter's `minFreeMemMB` (or `placement.defaultMinFreeMemMB`) off the node's last report,
     for both the memory check and the score. The fixed minute is the simple choice; measuring
     each worker's real footprint would replace it.
354. **Pairing happens only in a private chat, and pairing again moves the operator.** A
     `/pair <code>` sent in a Telegram group paired the operator to the group, so every member
     read the master's replies and notices; and pairing the same user again from another chat
     hit the one-operator-per-user rule, failed, and burned the code. The surface now marks a
     message from a chat other people read (`shared`), a pairing code is ignored there and stays
     good for a private chat, and pairing an already known user moves that operator's chat.
355. **A button press runs once even when Telegram refuses its answer.** The answer to a press
     (`answerCallbackQuery`) is refused when the press is older than Telegram's window, as after
     a restart, or when the text passes 200 characters. The refusal failed the whole update, so
     the surface delivered it again and the press handler ran up to five times. The press is
     now confirmed once handled; a refused answer is logged, and the text is cut to 200.
356. **Sign-in refusals anyone can cause are audited once a minute per reason.** Opening
     `/login` with no token or a made-up one, a Continue post with a made-up token, a junk
     proxy assertion and an unknown passkey each wrote an audit row. The audit log is
     hash-chained and never pruned, so a scanner on a public address could grow it without
     bound. These refusals now make at most one row a minute per action and reason. The reason
     is one of a fixed set of words: a proxy token that does not parse is `malformed token` or
     `unreadable token`, never the parser's message, which quotes the request.
357. **Signing out everywhere also kills sign-in links not opened yet.** `web logout` ended the
     sessions but left unused links good for the rest of their 15 minutes, so a link the
     operator feared leaked could still sign a browser in after the sign-out.
358. **An `edit`-tier worker cannot write inside `.git`.** Git runs code it finds there: hooks
     on `git commit` or `git push`, and `core.fsmonitor` or `core.hooksPath` from `.git/config`
     on something as plain as `git status`. A worker allowed to edit its working directory and
     run `Bash(git status *)` could write such a hook and run any command, past its allowlist.
     The permission settings now deny `Edit` and `Write` on `.git` and everything under it, at
     any depth, in the working directory and in every granted root (a worktree's `.git` is a
     file naming its git directory, so the name itself is denied too). The git commands the
     scope allows still change `.git` themselves. Other files an allowlisted command runs (a
     `Makefile`, `package.json` scripts) stay the operator's choice when they allow that command.
359. **A long Telegram reply sent in parts is not sent twice from its first part.** When a
     later part failed, the outbox's retry sent the whole reply again, so the operator read the
     first parts twice. The Telegram surface now remembers, per message, how many parts went out
     and the retry starts after them. It is kept in memory: a conductor crash in the middle of a
     long reply can still repeat its first parts, which is rare and harmless.
360. **`threads.restart` runs the operator's first prompt, and once per triaged message.** A
     follow-up that continues a waiting task replaces the thread's prompt, and pausing a node with
     `move` adds a pending move to its request, so the restart ran the follow-up alone or started
     a thread that moved itself again. The request now keeps `firstPrompt` once it is rewritten;
     a restart uses it and drops the move. One thread per triaged message (the `opened_by_message_id`
     key) meant a second restart in the same message stopped a task and ran nothing: it is now
     refused before anything stops, and a replayed restart of the same thread returns that thread.
361. **OAuth tokens of a custom MCP server follow the latest sign-in, and the open callback is
     audited once a minute.** A refresh that was answered after the connection was removed wrote
     its tokens back into the vault, and one answered after a new sign-in finished replaced the
     new tokens with the refreshed old ones (and dropped a sign-in started meanwhile). The vault
     entry is read again when the token endpoint answers: a removed connection keeps nothing, a
     newer sign-in wins, a waiting one is kept. `/oauth/callback` needs no session, so a made-up
     `state` is audited through the same once-a-minute refusal as the sign-in page (356); an
     expired real one is still audited each time.
362. **A sandboxed worker cannot reach host sockets that run commands.** bubblewrap bound the
     host root read-only, but a read-only mount does not stop a connect, so a worker could use
     the user's systemd through `/run/user/<uid>/bus` (`systemd-run --user` runs anything outside
     the sandbox), a tmux server or ssh-agent under `/tmp`, or a container engine's socket. The
     worker now gets a private `/tmp`, and `/run/user/<uid>`, `/run/docker.sock` and podman's
     socket are hidden. The hidden list of the home also gained browser profiles (Firefox keeps
     cookies unencrypted), keyrings, shell histories and the usual credential files of cloud,
     database and package tools. On macOS seatbelt has no equivalent cheap rule that we can check
     without a Mac at hand: the limit is in `docs/SECURITY-MODEL.md`.
363. **A local recogniser's output is JSON only when it is a JSON object with a `text`.** The
     `whisper-local` output was taken as JSON whenever it parsed, so a voice note of just a
     number (`42`) or the word `null` was heard as nothing and refused. Anything else is the
     plain transcript. A `words` value that is not a list is ignored, here and from the `http`
     provider.
364. **The `boot` item checks that the node's unit is enabled, not only installed.** A unit file
     turned off with `systemctl disable` stays on disk, so the check said "starts at boot" while
     the machine would come back without the node. Linux and WSL now ask `systemctl [--user]
     is-enabled fleetmind-node.service`, and the fix runs `systemctl [--user] enable` as the node's
     own user (a system unit only when the node runs as root), so it needs no sudo. On macOS a
     launchd agent turned off with `launchctl disable` is not detected yet: the check reads only
     that the plist is installed.
365. **An unsure dictated credential is dropped, not asked about** (PLAN 5.23). A voice message
     whose transcript is a command that carries a credential (`secret set`, `account token`,
     `account rotate`, `account code`) is stored only with the credential masked. When it also
     had an unsure word (any digit counts), the yes of the confirmation ran the stored text, so
     the secret was set to the literal `[removed]`. Such a message is now refused with "unsure
     words in a credential" and nothing runs; the operator types it or says it again.
366. **The redactor also masks a secret without its surrounding whitespace.** A value pasted into
     the web form or read from a secrets manager often ends with a newline, and a worker uses and
     prints it without one (`Authorization: Bearer <token>`), which the exact-value match missed.
     `Redactor.add` now adds the trimmed value too. The stored value is not trimmed: a private key
     needs its final newline. Encoded forms (base64 in a Basic header, percent-encoding) stay
     unmasked; masking is by exact value, as 5.6 says.
367. **A refused model window does not pause the account** (PLAN 5.24). The `claude-code`
     adapter turned every refused `rate_limit_event` into `limit_hit`, so a full per-model weekly
     window (`seven_day_opus`) paused the whole account until its weekly reset, up to seven days,
     although the meter and placement treat such a window as limiting that model only. A refused
     model window is now reported as that window at 100%; a run that really fails on it still
     reports `limit_hit` from its error or result text, which pauses the account as before.
368. **Full control ends with the policy that granted it.** An approved `full-control` policy
     narrowed by any other route (a template, a policy edit, a proposal) below the bypass tier
     left the sudoers drop-in on the node: root without a password under a normal policy. Each
     report from a node still claiming full control is checked against its active policy; below
     bypass, the conductor moves the node to `off`, audits `node.full_control_disabled` with
     reason `policy narrowed`, and the node removes the drop-in. Refines decisions 206 and 212.
369. **Root removes only the installer's drop-in.** When the node's user cannot delete the file
     the full-control marker names, `sudo -n rm` runs only for a path in `/etc/sudoers.d/`; any
     other path is an error, so a rewritten marker cannot make root delete another file.
370. **A project node chat's model menu reads the project's account pins** (PLAN 5.18). The menu
     of a node chat opened inside a project asked placement for that node only, so it listed the
     models of an account the project's pin leaves out; a model picked there was then refused when
     the next turn was placed on the pinned account. The menu and the choice now go through the
     same placement as the turn, with the chat's project.
371. **A thread starts once, whoever asks first** (PLAN 5.4, 5.0). Moving a thread off a paused
     node stops its old worker, and that end frees a slot, which ticks the threads and started
     the moved thread already; the move then started it a second time. With room for two workers
     on the account the thread ran twice on the new node; with room for one the second try was
     refused and the chat said "waiting to start" about a thread that was running. Starting now
     reads the thread again and does nothing unless it is still open.
372. **A card button that names no offered choice is sent empty** (PLAN 5.25). A Telegram press
     whose value had left the card's list (or a made-up one) sent no value, so the card fell back
     to the value the master proposed and applied it. The press now sends an empty value, which
     the card refuses as missing and keeps open; the proposal stands in only on the web form,
     where the operator sees it filled in.
373. **A setting card is checked against the settings registry when it is made** (PLAN 5.25,
     acceptance 29a). `ui.card set-setting` took any key and any node or project, so the master
     could post a card for a setting that does not exist, or a global-only one on a node, and the
     refusal came only when the operator submitted it. The card's parameters now need a known key,
     at most one of node and project, and a scope the key may be set at; otherwise `ui.card` is
     refused and nothing is posted. Whether the node exists is still checked at submit, as the
     settings screen does.
374. **A bot token is read whole, also when it ends in a dash** (PLAN 5.22, acceptance 26e).
     The token pattern ended with `\b`; a token whose last character is `-` (Telegram tokens use
     letters, digits, `_` and `-`) followed by a space or a line break, as in BotFather's
     message, lost that character, and `getMe` refused a good token. The pattern is now bounded by
     lookarounds on token characters.

375. **A setting change is confirmed only against the value it was asked from** (PLAN 5.16). A
     pending change shows "key: A -> B" and was applied whenever it was approved, even after the
     value had moved on: a lowering the master proposed, approved after the operator had set a
     lower value directly, raised the setting without the "sensitive when raised" question. The
     proposal now records A; an approval when the value is no longer A is refused and audited as
     `setting.stale`, and nothing changes. A cancel is always accepted.

376. **The admin socket refuses a request that is not a list of words** (PLAN 7). A line whose
     `argv` was valid JSON but not a list of strings (`{"argv":1}`, `{}`) threw inside the
     socket's handler, outside any catch, and stopped the conductor. It is now answered
     "malformed request" like a line that is not JSON, and the socket keeps serving. The CLI side
     fails with a message when the conductor closes the connection without an answer, instead of
     waiting forever.

377. **The vault file is synced before it replaces the old one** (PLAN 5.7). The vault holds the
     secrets and the conductor's identity key; it was written to a temporary file and renamed
     without a sync, so a power cut could leave an empty vault and every node would have to be
     enrolled again. The temporary file is now synced before the rename, as the node already does
     with its own state and the path backup target with its archives.

378. **A node starts again after a crash tore its last audit line** (PLAN 5.10). The node's
     local record is appended one JSON line at a time; a power cut in the middle of an append
     left half a line, and every start then failed on parsing it, so the node stayed down until
     someone edited the file. A line that does not parse is now skipped when the record is read
     (the hash chain shows the gap), and a start ends a torn last line so the next entry is whole.

379. **Turning web push off matches the endpoint as it was stored** (PLAN 5.18). A subscription
     is stored under its parsed endpoint (`new URL(...).toString()`), but the unsubscribe looked
     the raw text up, so an endpoint the parser spells differently (no path, a default port) stayed
     subscribed and the phone kept getting notifications. The unsubscribe now parses the same way.

380. **The built-in context store follows hand edits while it runs** (PLAN 5.13). The operator
     edits canonical notes as files, but the index was built only at start: a new hub note was
     missing from every pack and search until a restart, and a note relabelled from `work` to
     `personal` kept its old label in the index while `read` served the new body from disk, so a
     work worker could read text the operator had just moved out of its reach. Every listing now
     re-indexes the files whose size or change time moved (unchanged files are not read), and
     `read` takes the label and the body from the same text.

381. **A capture must land in a class its writer may write, after the mapping** (PLAN 5.13). A
     `context.mapping` rule by folder (for example `inbox` to `personal`) relabels new entries;
     a work worker's capture would then be filed as a personal note that personal workers read.
     The capture is refused when the mapped class is not one the caller may write. The handoff
     the conductor writes for a job also passes its title and summary, not only its body, through
     the redactor again.

382. **An answer to a thread that waits on the operator continues it** (PLAN 5.0). A thread whose
     job ended with something left for the operator (`waiting_owner`, no worker) took a follow-up
     only from the task's own web chat. In a node chat every next message was refused until the
     turn was stopped, and a reply in the thread's place in Telegram went to the master instead.
     Both now resume the thread with the message as its next step, as the task chat does, with
     or without the master.

383. **Clearing a task's model in its chat brings back the defaults chain** (PLAN 5.18). The
     model menu's "default model" row, the web route and the master's `threads_setModel` set an
     empty choice to the provider's default, skipping the project's, node's and account's
     defaults that a new task would take. An empty choice now resolves each part again through
     the same chain (project, node, account, provider), recording where it came from; the row
     reads "Use the default", and the check sits on it whenever the model came from a default.

384. **A remote MCP server's session is started again when it ends** (PLAN 5.15). The HTTP client
     kept its first `initialize` for the worker's whole life: a server that forgot the session
     (HTTP 404, as the streamable HTTP transport allows) or a start that failed once left the
     connection broken until the worker ended. A 404 on a request that carried a session now
     starts a new session and asks once more, and a failed start is tried again on the next call.
     Every request after `initialize` names the protocol version the server agreed to
     (`MCP-Protocol-Version`), as the 2025-06-18 transport requires.

385. **A local MCP server that exits is started again on the next call** (PLAN 5.15). The node
     kept writing to the dead process, so every later call waited the full 30 seconds and failed.
     When the process ends, its waiting calls fail at once and the next call starts it again;
     a server that fails to start is stopped and tried again the same way.

386. **One message on a worker's MCP socket is at most 8 MiB** (PLAN 5.13). The socket read
     newline-delimited messages with no bound, so a worker that wrote one endless line could grow
     the node agent's memory until it failed. A longer message gets an error and the connection
     is closed; the agent CLI's bridge sees the close like any other.

387. **A worker that asked for access waits for the answer** (PLAN 5.6, acceptance 8). A worker
     that called `access_request` and then ended its turn was released as "job done" and its
     thread reported done; the operator's Allow then found no worker and was refused as
     `worker_gone`, so an approval could never take effect for a job that did not keep busy while
     it waited (found on the real-machine run, step 7). A worker with a pending request is now kept
     until the answer (still bounded by its time to live), its thread waits on the operator and
     says for what, a grant reaches it as its next task as before, and a denial now does too:
     "finish without it and say what could not be done".

390. **The conductor does not open a store a newer release migrated** (PLAN 5.19, 5.21). A
     restore, or a move onto a machine with an older conductor, could hand it a store with
     migrations it does not know; it opened it and wrote to a schema it could not read
     correctly. Now it refuses with the migration's name and asks for that release or a later
     one. A restore then removes the directory it unpacked, and a move rolls back at the
     target's check, as for any other failed check.

391. **A worker's process is done when it exits, even if something it started holds its output**
     (PLAN 5.6, 5.8). The process helper waited for the output pipes to close. A descendant that
     left the process group (`setsid`, a daemon) and kept them open made a finished session, a
     gateway CLI call or a queue command wait until that descendant ended, and the kill on a
     timeout did not reach it. Once the process has exited, the pipes are cut, but only after
     everything it wrote has been read, so a slow reader loses no line.

392. **A request target that does not parse is answered 400, never thrown** (PLAN 5.9, 7). Both
     HTTP servers of the conductor (the node port and the web page) and the WebSocket upgrade
     built the request URL with `new URL`, which throws on a target such as `//[`. The throw came
     outside every handler's error path, so one unauthenticated request ended the conductor. They
     now use `URL.parse`: a target that does not parse gets 400, and an upgrade to one is dropped.

393. **Uninstalling a node removes full control's sudoers drop-in** (PLAN 5.26, 7). `fleetmind-node
     uninstall` deleted the state directory, and with it the only record of the drop-in the
     installer wrote with `--full-control`, so the node's user kept passwordless root after the
     node was gone. The drop-in is now removed first, the same way `full-control off` removes it;
     when that fails the command prints the `sudo rm` line to run instead of losing the path.

394. **A new connection that labels its writes is described as declared** (PLAN 5.17). `connection
     add --brands yes` answered that branding was "not declared", the text meant for `unknown`.
     It now says the connection labels what it writes and that workers only read through it, or
     write through its `--write-route` when one is set, while attribution is omitted. A command
     refused by a schema check (for example an `api` connection with no `--secret`) now answers
     with the fields at fault instead of the check's raw JSON.

395. **A worker that never started, or that ended while starting, leaves nothing on the node**
     (PLAN 5.2). A spawn that failed after its directories were made (the gateway, the wrappers
     or the bridge) left the directory, and its time-to-live timer later reported an `ended`
     worker the conductor had never seen start. The setup is now undone on failure, and the
     timer is armed only once the worker is registered. The time to live also runs outside the
     node's ordered instruction queue, so it could end a worker while a task was starting its
     agent: the process then started after the stop, with its directory gone and nothing left to
     stop it. A task now refuses an ended worker after each wait, and a process that started for
     one is killed at once.

396. **Every configuration key can be set from the environment** (PLAN 6). The loader found the
     keys to read from `FLEETMIND_*` in the parsed file with its defaults, so a key with no
     default and absent from the file (`web.publicUrl`, `limits.minFreeMemMB`, `git.identity`,
     `backup.target`, and others) ignored its variable without a word. The keys now come from the
     schema itself, a union such as `backup.target` offering the keys of each kind, and the file is
     checked once, after the variables are applied, so a variable can also correct a file value.
     A refused configuration names the file and the variables that were read, then each fault by
     its key, instead of the validator's raw JSON.

397. **One conductor per data directory** (PLAN 5.0, 6). A second `fleetmind serve` on the same
     data directory with another node port started beside the running one, and its first act
     was to delete the running conductor's admin socket, so `fleetmind <command>` on the host
     found no conductor; with the web port free as well it would have run a second master on one
     store. The conductor now connects to the admin socket before it binds anything and refuses
     to start if a conductor answers there. A socket left by a conductor that died refuses the
     connection, so a crash never blocks the next start. A pid file was not used: a stale one
     whose pid was reused would block every start until removed by hand.

398. **A pull request from a fork never runs on the self-hosted runners** (PLAN 12). The runners
     are the maintainers' own machines, and `ci.yml` and `secrets.yml` ran any pull request's
     code there, a fork's included, once the repository is public: its install scripts and
     tests would run with the maintainer's files and signed-in sessions in reach. Both jobs now
     run for a pull request only when its branch lives in this repository; a fork's is checked
     by a maintainer locally, or pushed to a branch here first. A skipped job reads as passed,
     so the pull request text says what was run. `cla.yml` already checks out the base commit
     only. `docs-match.test.ts` asserts both rules for every workflow.

401. **`fleetmind-node login` reads the node's state and nothing more** (PLAN 5.2, 5.24). The
     command built the whole node to find the adapter, and building a node reaps the workers it
     finds on disk as leftovers of a crash and clears any move in progress. Run while the node
     service was up, as the sign-in failure message tells the operator to, it killed every
     running worker and deleted its directory. It now opens only the node's state and its
     adapters.

402. **A move's opened chunks go with a failed receive** (PLAN 5.19). The chunks of a move are
     opened on the target as they arrive, and they hold the vault key. A missing chunk or a
     snapshot that failed its hash returned before the cleanup ran, so they stayed on disk until
     the old conductor's discard arrived or the node restarted. Every refusal of the step now
     removes them.

403. **One unreadable skill folder does not end the node agent** (PLAN 5.16 Skills). The node
     lists its skills with every metrics report, from a timer. A `SKILL.md` it may not read, or a
     folder removed while it looked, threw out of that timer and ended the agent, again after
     each restart. Such a folder is now skipped, and only the head of a `SKILL.md`, where the
     frontmatter is, is read.


404. **One node agent per state directory** (PLAN 5.2, 5.3). `fleetmind-node run` started by
     hand while the node's service ran built a second agent on the same directory, and its start
     took the running agent's workers for leftovers of a dead agent: the running job failed and
     its agent process went on with no supervisor (found while running step 29 of
     `docs/E2E.md`). The running agent now holds `agent.sock` in its state directory and `run`
     refuses to start when an agent answers there, before the node is built. The liveness check
     is the conductor's (decision 397), shared from `core`. A state directory too deep for a
     socket path runs unguarded, as before.

405. **An unreachable git backup target is an error, not an empty one** (PLAN 5.21). The git
     target read any failed fetch as "the branch does not exist yet", so a remote that was down
     or refused the credentials listed no archives: `backup test` and `fleetmind restore` said
     there was nothing to restore. A failed fetch is now checked with `git ls-remote`, and only
     a remote that answers without the branch counts as empty. Git runs with no terminal prompt
     and a ten-minute limit, so a remote that asks for a password cannot hold the backup lock.

406. **A passkey's key must fit its algorithm** (PLAN 5.18, Sign-in). Registration took any
     elliptic-curve key under ES256 and any RSA key under RS256. ES256 now means a P-256 key
     and RS256 a key of at least 2048 bits; anything else is refused when the passkey is added.
     Web push sends with redirects refused: a push service answers the request itself, and a
     redirect would let a subscription point the conductor at another address.

407. **An action card on the web speaks the interface language** (PLAN 5.25, 5.27). A card's
     title, field labels and choices were the English its kind writes for Telegram, so a web
     chat in Portuguese or Spanish showed "Pause box" and "Let it finish". The web page now
     takes them from the interface catalogue (`card.title.*`, `card.field.*`, `card.option.*`,
     and for a setting card the setting's own name and choices), falling back to the card's
     English where a key is missing. Telegram keeps the card's English, as every chat reply
     does: the reply catalogue ships English only.

408. **A node finishes only its own worker's tasks** (PLAN 5.2, 5.10). A worker event names its
     task, and a `done` event finished whatever task it named: a node could mark a task of
     another worker, on another node, done or failed with a summary of its choosing, and the
     thread waiting on it then reported that summary as the result. The conductor already
     refused an event for a worker that is not the node's own; it now also ignores a task that
     is not that worker's. The event is still stored and acknowledged under its own worker, so
     the node does not send it again.

409. **A triaged message acts once** (PLAN 5.0, acceptance 18e). A triage step can run again
     for the same message: after the master crashed, hit its usage limit or failed once it had
     acted. `threads.open` and `threads.restart` already gave back the thread the message had
     opened, but every other call with an effect ran again: a follow-up was delivered twice
     (`threads.route`, `threads.send`, `workers.send`), and so were a message to a node chat, a
     task added to a loop, a policy or setting proposal, an access request, an artifact move,
     an action card and a context note; a step that failed after routing a follow-up also
     opened a new thread with the same text. Such a call by the master now records
     `master.acted` with the message id, the tool and what it acts on (the thread, worker, node,
     loop, setting key and so on, not its wording, which a second run changes), and the same
     call for the same message and target returns the first answer without acting. The fallback
     that opens a thread first looks for a thread the message already reached and names it
     instead ("…, but your message reached t1").

410. **A bypass worker on a full-control machine runs outside the sandbox** (PLAN 5.26, 5.2).
     Bubblewrap sets the no-new-privileges flag, so inside it `sudo` never runs: on a Linux node
     with a sandbox, full control granted passwordless root that no worker could use, and on a
     node without one the bypass tier was refused outright. A worker in the bypass tier now runs
     unwrapped when the node holds the installer's full-control marker (written by a person on
     the machine with sudo) and its approved policy allows bypass; the machine is the boundary
     the operator chose, as a container or VM would be. Every lower tier keeps the sandbox, and
     turning full control off removes the marker, so bypass needs a sandbox again. The installer
     also says what to do when the user has no systemd user session (a shell from `su` or
     `sudo -u`) instead of failing on systemd's bus error.
411. **A node's sign-in runs in its own process group** (PLAN 5.24). The provider's sign-in was
     started as a plain child and waited on until its output closed. A helper it left running (a
     browser opener, a local callback server) kept that output open, so the time limit killed the
     sign-in but not the helper, the sign-in never ended, nothing was reported, and every later
     sign-in for that account was refused as already running until the node restarted. It now
     runs through the same process helper as workers: its own group, the pipes cut once the
     sign-in is gone, and the whole group stopped at the time limit and when it ends.
412. **A duration has at most four digits** (PLAN 5.16, 5.12). A duration setting
     (`approvals.grantTtl`, `artifacts.retention`) took any number, so `/set approvals.grantTtl
     99999999999y` was accepted and the next grant's expiry lay past the last valid date: its
     reply, and every screen showing that time, failed. The amount is now 1 to 9999 of its unit
     (9999 years at most), checked by the one pattern every duration shares; the settings form
     already offered at most 999.
413. **A long time limit waits in steps** (PLAN 5.2, 5.24). Node cuts a `setTimeout` longer than
     about 24.8 days to 1 ms, so a worker given a time to live of 25 days or more (the settings
     form offers up to 999 hours and 999 days) was killed at once as "time to live reached", and
     a master paused until a usage reset that far away woke at once. Both now use
     `setLongTimeout` from `@fleetmind/core`, which waits in steps of at most that length.

414. **A release that carries only notes gets no note of its own** (release flow). Each release
     note went out as its own pull request, which the next release then noted again, so the
     notes fed themselves. A pull request that changes only `docs/PROGRESS.md` or
     `docs/DECISIONS.md` (no test reads them) is merged into `main` once `main` is green, without a
     staging run and without a further note; it is named in the next release that ships code.
415. **The attribution check reads through markup and lookalike characters** (PLAN 5.17,
     acceptance 20e). "Generated with **Tool**", a link written as HTML (`<a href=…>Tool</a>`), an
     underscore before "Generated", a non-breaking hyphen in `Co-Authored-By`, a fullwidth letter
     or a zero-width mark all hid a marker from the content check. A text is now normalized
     (NFKC, zero-width marks removed, every dash read as `-`) before the rules run, and Markdown or
     HTML markup may sit between a phrase and the tool it credits. Two markers one tool adds by
     default are also caught: the `aider: ` prefix on a commit message and the `(aider)` suffix on
     the author's name. A finding may show the normalized form of the text; it is only shown to the
     worker and hashed for the audit, never used to edit the text.
416. **A node allows five minutes of clock difference** (PLAN 5.2, 5.19). The conductor stamps an
     instruction with its own clock and a 60-second life, and the node compared that with its
     own clock: a machine whose clock ran a minute ahead (no time sync, a laptop back from sleep)
     refused every instruction as expired, and a handover the same way. The node now counts an
     instruction or a handover as expired only five minutes after its end
     (`MAX_CLOCK_SKEW_MS`). Replay stays closed by the counter and the per-session keys; expiry
     only bounds how long a frame may be delayed. Past that, the refusal says how many seconds
     ago the instruction was issued by the node's clock, so the cause shows in the conductor.

417. **A scope cannot set git, TLS trust or SSH agent variables** (PLAN 5.6, 5.10). A worker's
     scope variables were refused only for names that redirect the process itself. `GIT_CONFIG_*`
     can set `core.fsmonitor` or an alias, and `GIT_SSH_COMMAND` names a program, so an
     allowlisted `git status` or `git push` would run any command, the same escape the `.git`
     deny rules close; `NODE_TLS_REJECT_UNAUTHORIZED` or `NODE_EXTRA_CA_CERTS` would let a proxy
     read the CLI's traffic with its token; `SSH_AUTH_SOCK` would reach an agent socket of the
     node's user. These names are now refused, in any letter case. Common names such as
     `NODE_ENV` stay allowed, and so do proxy variables, which see only encrypted traffic while
     the certificates are the system's.

418. **Command words are read as typed** (PLAN 5.1, 5.15). Three parsing faults of the command
     layer, fixed: a chat command holds no hyphen, so `/node_full_control` and
     `/connection_sign_in` read every underscore after the first as a hyphen (they were cut at
     the second underscore and refused as unknown); a `KEY=value` pair of `connection add` and
     `connection set` splits at the first `=` only, so an `--env` value holding one (a URL
     query, base64 padding) is kept whole; and the value of `secret set` is free text like the
     prompt of `run`, so a part of it that starts with `--` is no longer taken as a flag and
     dropped from the stored secret.

419. **A usage limit's reset in the past, and a checklist that cannot be read, are not taken at
     their word** (PLAN 5.5, 5.14). A limit whose reported reset time has already passed on the
     conductor's clock (a skewed clock, a stale message) counts as a limit with no reset time:
     the account waits the default five minutes and a loop doubles its wait, where before it
     waited for nothing and every retry ran into the limit again. After the task of a checklist
     loop, a checklist that cannot be read (removed, too large) no longer lets the task count as
     done: the task goes back to the queue, and reading the queue again pauses the loop if the
     file stays unreadable.

420. **A policy change names every way it widens** (PLAN 5.6, 5.26, acceptance 5e and 30).
     The risk list shown next to Approve, and used by `node full-control <node> off` to tell
     whether the normal template only narrows, left out four ways a policy can widen: emptying
     or adding to the node's model list (an empty list means any model), changing the node's
     label (it decides which classified connections, notes and artifacts the node may hold),
     showing the metadata of restricted artifacts again, and raising or removing the artifact
     size and disk caps. So turning full control off on a node narrowed to one model, or with
     hidden metadata, put the template's wider values in place without an approval. Each is
     now named; turning full control off keeps the narrower policy and drops only the
     elevation.
421. **At its disk cap a node removes the oldest copies whose retention lets them go** (PLAN
     5.12). Before it keeps a new output file or accepts a transfer that would pass
     `artifacts.maxDiskMB`, the node deletes its oldest copies (by when they arrived there) whose
     retention is `ttl` or `job+`, never a `keep` one, a restricted one, one still being written
     or sent, and none at all when removing every eligible copy would still not make room; then
     the new file is not kept, as before. Each removal is in the node's record
     (`artifact.evicted`) and reported to the conductor, which keeps a tombstone (`expired`,
     audited) once the last copy of a non-`keep` artifact is gone, also when the node was
     offline and the copy is found missing at reconnection. So that the node knows the
     retention in force, the conductor sends the artifact's full rule, retention included,
     when it registers one whose retention is not `keep`. The cap counts only the node's
     artifact store; free disk space below the reserve still refuses without removing anything.

422. **The adapter contract kit checks what the node relies on, with no silent skips** (PLAN
     5.8, 5.24). Three checks join the kit: stopping a task, in either mode, leaves no process
     the agent started behind (a driver gives a `background(pidFile)` prompt); `loginCommand`
     signs a profile in with no terminal and a minimal environment, as a remote sign-in runs
     it; and an adapter that declares `midTaskInput` fails the kit when it has no `input()` or
     its driver no `input` prompt, where before the check was skipped. The plan's `loginFlow`
     is `loginCommand` plus the node's runner (decision 135); the kit tests that form.
423. **Spoken replies stay in Telegram; the web chat answers voice with text.** Acceptance 27
     says the web upload path "does the same". The plan's setting for spoken replies is
     `surfaces.telegram.voiceReplies`, and the web chat has no audio player for replies, so a
     recording from the web composer is transcribed, confirmed and triaged exactly like a
     Telegram voice message, and its answer is text. A spoken answer in the web chat would need
     its own setting and a player; it is not part of the MVP.
424. **A profile's nodes narrow placement, it carries its capabilities, and the master can
     apply it** (PLAN 5.5b). A profile with several allowed nodes used to leave the choice to
     placement over every node, a single one was only a default that a named node or a moved
     thread replaced, and its capabilities were not stored. Now its allowed nodes are a list
     placement keeps to (a named node outside it is refused with rule `profile_nodes`, a thread
     that moves keeps the list), `profile add` takes `--fs`, `--network`, `--secrets` and
     `--tools` and checks them and the node labels when the profile is saved, and the master's
     `threads.open` takes `profile`, whose values fill in only what the master left out. A
     profile still grants nothing: every rule of placement and policy applies to the result.
425. **`--help` never runs a command the CLI runs itself.** `fleetmind serve --help` started a
     conductor in the current directory (creating its data folder and a vault key), and
     `restore --help` and `transfer-receive --help` ran their step. On these three commands
     `--help` now prints the usage and exits; commands sent to a running conductor are
     unchanged.
426. **No outbound write carries a released secret value.** Decision 117 refused a push holding
     a secret value the node released, but the other channels of the same gate (the text of a
     pull request, issue or comment through the `gh` wrapper, and the write of an MCP or `api`
     connection) let one through. Every write the gate sees is now refused when any string in
     it holds such a value, whatever the attribution setting. Reads are not checked: exfiltration
     by a read or by a program that bypasses its PATH is held by the tier and the sandbox, and
     egress filtering stays phase 2.
427. **A rolled-back move is dropped on the target whenever it is reachable.** The copy a
     target unpacks holds the store and the vault key. A rollback told the target once to drop
     it; a target that was away, or still unpacking when the old conductor gave up waiting,
     kept the copy for good and refused every later move. The old conductor now keeps the
     targets still to tell in its store and tells each when it next connects, across restarts,
     and a target drops a copy it finishes unpacking after the discard arrived.
428. **On a node without a sandbox, the full-control marker counts only when root really works**
     (PLAN 5.26, decision 410). The marker is a file in the node's state directory, written by
     the node's own user. A sandboxed worker cannot see that directory, but where the node has
     no sandbox any worker runs as that user and could write it, and the refusal of the bypass
     tier on such a node would then lift without the operator's installer having run. There the
     node now also checks that passwordless `sudo -n true` succeeds, which only the installer's
     sudoers drop-in grants: with it, a worker already reaches root, so the marker opens nothing
     new; without it, the bypass tier stays refused.
429. **A receiving machine marks the move before it unpacks anything** (PLAN 5.19, decision 427).
     The marker `received.json` is what lets a rolled-back move find and drop the copy on the
     target. It was written after the store and the vault key, so a receive the node killed at
     its timeout part way through left a copy with no marker: no discard removed it, and the
     machine refused every later move. The marker now comes first.
430. **Scheduled tasks own their retries; a thread is one attempt** (PLAN 5.30, owner request
     of 2026-12-02). A thread pinned to an offline node already waits and starts when the node
     returns, but it keeps no attempts, no responsible node and no solution, and it never ends.
     A scheduled task is its own record: each attempt is a row, and a started attempt is a
     thread, so a failed run can be tried again later as a fresh thread. "Asking every node" is
     the placement check run for each node with the rules that pass by themselves set aside
     (offline, paused, busy, memory), not a question sent to a worker on every machine: it
     costs nothing, needs no machine online and gives the same answer the placement will. An
     attempt is recorded every retry interval (60 minutes), but the sweep also starts a waiting
     task the moment a capable node can take it, so a machine that comes back does not wait
     for the hour; only waits for a node start early, a run that failed waits its interval.
     Limits, taking the safer option: 168 attempts by default (a week), a task no node can do
     any more fails at once, a stopped thread cancels its task rather than retrying it, and one
     chat message triggers one task. The web view waits for an approved mockup; until then
     `/tasks` and the master show everything.
431. **A scheduled task follows its thread when it is run again** (PLAN 5.30, found in review).
     `threads.restart` stops a thread and opens a new one with `restartOf`. A scheduled task
     whose thread was restarted would have read the stop as a cancel while the work ran on in
     the new thread, and a task waiting after a failed run would have started a second copy at
     its hour. The sweep now adopts the newest restart of the task's thread as the task's next
     attempt (the old one closed as `stopped`, "run again as t<n>"), audited as
     `scheduled.restarted`. A restart of a thread whose task already ended changes nothing.
432. **The readiness panel works without the page script** (PLAN 5.29 and 5.18, mockup in #86).
     Check again and Fix are a plain form posted to `/api/nodes/<node>/readiness`; the node sends
     its new report before it answers, so the page shown after the redirect already has the
     result. The script only swaps the fixable rows to "Fixing" and hides the buttons while the
     post runs. An offline node shows its last report with no buttons, since nothing could run.
433. **The web view of scheduled tasks reads the store and the placement check** (PLAN 5.30,
     mockup in #223). `/scheduled` lists the latest 50 tasks with the same state, node and words
     filters as the audit page; `/scheduled/s<n>` shows one. "Why only <node>" runs the same
     placement check as the conductor for each enrolled node, so the reason a node cannot take
     the task is the one the master would give. Cancel is a plain form posted to
     `/api/scheduled/s<n>/cancel`, the same path as `task cancel`, and stops the running thread.
     The rail gets a Scheduled entry, as in the mockup.
