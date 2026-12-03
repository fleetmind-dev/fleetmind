# Security model

This document is for someone reviewing Fleetmind's security: what it protects, who it defends
against, where each defence lives in the code, which test shows it working, and where it stops
working. It describes what is built. [PLAN.md](PLAN.md) is the design intent (section 9 is its
short summary) and [DECISIONS.md](DECISIONS.md) records where the build differs from it. Where
the two disagree, this file follows the code, and section 9 lists the differences.

Numbers like "acceptance 8" refer to the acceptance criteria in PLAN.md section 10. Test paths are
relative to the repository root.

To report a vulnerability, see section 10.

## 1. What Fleetmind is, security-wise

Fleetmind runs agent CLIs ("workers") on machines the operator owns, driven by one
**conductor** and a **master** agent that the operator talks to in a chat. Workers run code and
read files, so the interesting question is never "can a worker do harm" (it can, inside its
scope) but "can anything make a worker, the master or a stranger do more than the operator
allowed".

The design rests on three rules:

1. **Policy lives in one place.** Node policies, account bindings and settings are stored in the
   conductor and changed only by an authenticated operator. Neither the master nor any worker
   holds, edits or approves policy.
2. **Enforcement is outside the agent.** Every request is checked at the conductor, again at the
   node, and secrets are released by the vault only by name. The agent CLI's own prompts are
   never the boundary.
3. **Output is data.** What a worker or the master writes is never parsed as an instruction to
   the conductor. Control messages travel only on the signed conductor channel and the
   capability API.

## 2. How to read the claims

Each control below is marked with where it is enforced and what proves it. Three caveats apply
to the evidence as a whole.

- **The test suite never calls a model.** Workers are driven by a scripted agent (a fake
  provider, and a stub of the Claude Code CLI that accepts the same flags and applies the
  permission settings it is given; DECISIONS 27). The tests prove Fleetmind computes and ships
  the right settings, and that the stub honours them. They cannot prove the real CLI honours
  every rule. An opt-in test (`FLEETMIND_REAL_CLI=1`, `packages/adapter-claude-code/test/adapter.test.ts`)
  runs the real CLI with no login, which proves the flags are accepted and nothing more.
- **OS-level sandbox tests need a sandbox.** The test that makes the operating system refuse a
  worker's read or write (`apps/conductor/test/policy.test.ts`, "with a sandbox, the operating
  system refuses too") is skipped on hosts with neither bubblewrap nor `sandbox-exec`. The
  command lines the sandbox produces are tested everywhere (`apps/node/test/sandbox.test.ts`).
- **Tests run in one process tree.** The integration tests start real conductor and node
  agents over real WebSockets, but on one machine. Nothing here was tested across a hostile
  network.

## 3. Components and trust boundaries

```
 operator ──chat / host CLI / web──▶ conductor ◀──outbound WSS──▶ node agent ──▶ worker processes
                                     │  store, vault, policy,        │  state, keys, artifacts,   (agent CLI,
                                     │  audit, context, master       │  sandbox, gateway           child of node)
```

What each part is trusted to do:

- **Operator.** Fully trusted. Identified by a chat user id that was paired with a one-time
  code, or by access to the conductor host (the CLI talks over a Unix socket, mode 0600, in the
  data directory). Whoever can use that socket owns the install (DECISIONS 62).
- **Conductor.** Trusted with everything except credentials created on a node
  (`node-login` and pinned accounts) and artifact content. It holds the vault, the policies,
  the audit log, the context notes and the signing key. It is the most valuable target. A
  compromised conductor can do anything the policies could allow, and can tell nodes to run
  workers (7.7).
- **Node agent.** Trusted on its own machine. It verifies every instruction, holds its own
  copy of its policy, and releases nothing a signed instruction did not name. It opens no
  listening port (acceptance 1).
- **Worker.** Untrusted. It is an agent CLI process that reads untrusted text all day. It is
  started by the node agent, inside a sandbox when the host has one.
- **Master.** Untrusted in the same way as a worker, but it sits on the conductor host. It is a
  supervised child process that runs short triage steps in the `strict` tier with only the
  capability tools (`apps/conductor/src/master-child.ts`, `capabilities.ts`). It is not put in an
  OS sandbox by Fleetmind.
- **Chat service and TLS front.** Trusted for delivery, not for content. The session between
  conductor and node has its own authentication and encryption inside TLS, so a TLS-terminating
  proxy sees only ciphertext of the inner channel.

The boundaries that matter, in order of how much each is worth:

1. Worker to node (the sandbox, the permission settings, the scrubbed environment).
2. Node to conductor (the authenticated channel and signed instructions).
3. Chat and web to conductor (operator identity).
4. Conductor to the outside (connectors, the outbound-write gate).

## 4. Assets

- **Provider credentials.** Subscription tokens and API keys. Pinned and `node-login`
  credentials never leave their node. `vault-token` and API-key credentials sit in the
  conductor as ciphertext and travel sealed to one node at a time.
- **Vault secrets.** Named values (tokens, keys) released to a worker by an approved scope.
- **The machines.** What a worker can read, write or reach: files under its roots, the network,
  other credentials on the host.
- **Node and conductor identity keys.** Ed25519 signing keys and X25519 sealed-box keys. The
  node's are in its state directory; the conductor's is a vault entry.
- **Work artifacts and context notes.** Files workers produce, and shared notes. Both carry a
  classification (for example `work`, `personal`) that decides where they may go.
- **The audit log.** Evidence of what was asked, granted and refused.
- **Operator attention.** Approval fatigue is a real attack surface; see 7.5.

## 5. Adversaries

| Adversary | Starting position | Section |
|---|---|---|
| Compromised or prompt-injected worker | Runs code as a node's worker user, inside its scope | 7.1 |
| Network attacker | Can read, alter, replay and drop traffic between node and conductor | 7.2 |
| Stolen node key | Has a node's key files, from a disk, backup or a worker that read them | 7.3 |
| Stranger in chat or on the web | Can message the bot or reach the web page | 7.4 |
| Malicious repository or task content | Controls text and files a worker reads | 7.5 |
| Supply chain | Controls a dependency, a release artifact or a CI download | 7.6 |
| Compromised conductor host | Has root or the conductor's user on that host | 7.7 |
| Prompt-injected master | The master reads worker results that came from untrusted text | 7.5, 7.8 |

Out of scope: a malicious operator, physical access to an unlocked machine, a compromised chat
account of the operator (it is the operator, as far as Fleetmind can tell), and attacks on the
provider's own service.

## 6. Core mechanisms

These are shared by most threats below.

### 6.1 Identity, handshake and channel

- Each node has an Ed25519 identity and an X25519 box key. The conductor's public key is
  pinned in the node's config at enrolment, carried in the enrolment code as a fingerprint.
- Handshake (`packages/protocol/src/session.ts`): the node sends a nonce and an ephemeral
  key, the conductor signs both sides' nonces and keys, the node signs the same transcript back.
  The signed transcript includes the signer's role and the node id. The session key comes from
  X25519 over the ephemeral keys, with one key per direction.
- Frames are AES-256-GCM, sealed on top of TLS. The counter must advance by exactly one, so a
  replayed, dropped, duplicated or reordered frame ends the session (DECISIONS 7).
- Instructions are signed by the conductor as the exact JSON text sent, carry the node id, a
  counter and an expiry, and are parsed only after the signature verifies. The node accepts a
  fixed set of operations; an unknown operation fails schema validation even if signed
  (`packages/protocol/src/messages.ts`, `verifyInstruction`). The counter floor is the larger of
  `last + 1` and the clock in microseconds, so a restored conductor database cannot reissue old
  counters (DECISIONS 17). A node allows its clock to run up to five minutes ahead of the
  conductor's before it counts an instruction as expired (`MAX_CLOCK_SKEW_MS`, DECISIONS 416).
- Evidence: `apps/conductor/test/transport.test.ts` (acceptance 2: wrong pin, unknown key,
  replayed handshake, replayed message in either direction),
  `packages/protocol/test/enrol-session.test.ts` (channel, signature binding),
  `packages/protocol/test/messages.test.ts` ("rejects unsigned, forged, wrong-node, replayed and
  expired instructions", "rejects operations outside the fixed set, even when signed").
- Limits: a new session for a node id replaces the old one (`apps/conductor/src/hub.ts`), so
  whoever holds the node's key can displace the real node. The conductor key is a single
  long-lived key with no rotation command in this version. Forward secrecy covers the
  channel (ephemeral keys); it does not cover sealed boxes, which use the node's long-lived box
  key.

### 6.2 Policy and the three enforcement points

The envelope is the node policy (`packages/protocol/src/policy.ts`, stored and signed by
`apps/conductor/src/policies.ts`) together with the account's own limits. A new node starts with
`deny-all`. The three places that enforce it:

1. **Conductor** (`apps/conductor/src/workers.ts`, `scheduler.ts`, `capabilities.ts`,
   `policies.ts`). Every spawn, grant and master call is checked with `checkSpawn`,
   `checkScope` and the account lists. A scope outside the envelope is refused, not trimmed
   (DECISIONS 10), with the rule that failed.
2. **Node** (`apps/node/src/workers.ts`). The node checks the instruction against its own copy
   of the policy, using the same functions. It also recomputes the permission settings and
   refuses any spawn whose settings differ from what the scope produces
   (`permissions_mismatch`), resolves paths and symlinks and checks they are still inside a policy
   root (DECISIONS 33), and refuses a connection its policy does not list.
3. **Vault** (`apps/conductor/src/secrets.ts`). A secret is released only to an active worker
   whose effective scope names it, on a node whose policy lists it, and each refusal is audited.

A policy the signature does not verify is treated as no policy (`Policies.active`).

Evidence: `apps/conductor/test/policy.test.ts` describes "restricted work machine (acceptance 5)",
"nothing widens its own access (acceptance 8)", "vault-token accounts (acceptance 13)",
"two accounts on one node (acceptance 7)", "no prompts on the node (acceptance 12)". The unit
matrix is in `packages/protocol/test/policy.test.ts` (table-driven allow and deny cases for
accounts, spawn, scope, traversal and artifact moves). The tamper case is in
`apps/conductor/test/store-vault.test.ts` ("versions and signs every change, and treats a
tampered row as no policy").

### 6.3 Approvals

- Policy changes are proposals. The approval text lists what the change newly allows, computed
  from the policy before and after, not written by the proposer (DECISIONS 42).
- A chat approval is a button with a one-time id. A press counts only from a paired operator
  identity, once, before it expires (24 hours), and only when `approvals.mode` is `chat`
  (`apps/conductor/src/approvals.ts`). A real button pressed by another person is audited;
  made-up button data from a stranger leaves no trace.
- Grants are narrow: one item, one worker, an expiry. There are no wildcards. A request that
  names another account or node cannot be granted at all (DECISIONS 40).
- A change to a sensitive setting is confirmed in chat whatever `approvals.mode` says, because
  that mode is itself a setting (DECISIONS 84).
- Evidence: `apps/conductor/test/policy.test.ts` (a forwarded button from another identity is
  ignored and audited; a replayed button answers "already answered"),
  `apps/conductor/test/settings.test.ts` (acceptance 19d, 19e),
  `apps/conductor/test/attribution.test.ts` and `loops.test.ts` (a stranger's press of a real
  approval does nothing).
- Limits: approval is only as good as the operator's reading of it (7.5). `approvals.mode: off`
  is what `fleetmind setup` writes by default; in that mode access requests are denied and
  logged, and policy proposals wait for the host CLI.

### 6.4 Audit log

- Every instruction, grant, denial, spawn and stop is a row in an append-only table whose rows
  each hash the previous one (`Store.audit`, `Store.verifyAudit` in
  `apps/conductor/src/store.ts`). `audit verify` in chat or on the host recomputes the chain.
- The node keeps its own record of what it executed (`audit.jsonl` in its state directory,
  rotated at 10 MB with five older files kept, the chain continuing across them) and
  reports its last accepted instruction on every connect. A node that is ahead of the store, or
  disagrees on the hash, is recorded as `audit.mismatch` (DECISIONS 17).
- Evidence: `apps/conductor/test/store-vault.test.ts` ("chains the audit log and detects a
  changed or deleted row", "never writes a registered secret to the audit log").
- Limits: the chain is unkeyed and not anchored anywhere outside the database. Someone who can
  write the database can rewrite history and recompute every hash; the chain detects accidents and
  partial edits, not a determined attacker with write access. The node's local record is a
  plain file readable and writable by the node's OS user (see 7.1 when no sandbox is present).

### 6.5 Redaction

- A redactor masks exact values of every secret and credential the conductor or a node has
  released, in logs, events, audit detail, stored text and web responses
  (`packages/core/src/redact.ts`). The store redacts in its write path for all text, not per
  column (DECISIONS 55). Web output is redacted once more on the way out.
- Evidence: `packages/core/test/redact-log.test.ts`; the canary test in
  `apps/conductor/test/policy.test.ts` ("secret values never leak (acceptance 11)");
  `apps/conductor/test/web.test.ts` ("gives every MVP screen its data, and no secret in any of it").
- Limits: matching is by exact value, with a minimum length of four characters. A worker that
  prints a secret in another encoding (base64, split across lines, reversed) is not caught.
  Redaction is a safety net for accidents; it is not a defence against a worker that wants to
  leak. The conductor database is not encrypted at rest and holds prompts, worker output (after
  redaction) and chat text. Treat the data directory as sensitive.

## 7. Threats

### 7.1 Compromised or prompt-injected worker

The worker runs attacker-influenced code or follows attacker-written instructions. It wants to
widen its scope, read other credentials, reach other machines, or change its own rules.

**Controls as built**

- *Scope fixed at spawn.* Secrets, roots, network hosts, tools and tier are computed by the
  conductor from the envelope and shipped in the signed instruction. A worker cannot change them.
  Enforced in `workers.ts` (conductor and node) and `packages/protocol/src/policy.ts`.
- *Scrubbed environment.* The agent process gets a fresh environment: `PATH`, a private `HOME`
  and `TMPDIR` inside the worker directory, `LANG`, and the scope's own variables and granted
  secrets. Names that would redirect the agent (`PATH`, `HOME`, `LD_*`, `NODE_OPTIONS`,
  `CLAUDE_*`, `ANTHROPIC_*`, `FLEETMIND_*` and similar), change the TLS certificates it trusts
  (`NODE_EXTRA_CA_CERTS`, `NODE_TLS_REJECT_UNAUTHORIZED`, `SSL_CERT_*`), make git run a command
  (`GIT_*`, such as `GIT_CONFIG_*` or `GIT_SSH_COMMAND`) or reach an SSH agent (`SSH_AUTH_SOCK`)
  cannot be set through a scope, in any letter case
  (`apps/node/src/workers.ts`, `environment` and `RESERVED_ENV`). Evidence:
  `apps/conductor/test/workers.test.ts` ("gives the worker a scrubbed environment and its own
  home"), and the adapter contract kit (`packages/adapter-sdk/src/contract.ts`, no environment
  leakage).
- *Permission settings by tier* (`packages/adapter-claude-code/src/permissions.ts`). `strict`
  allows read tools and nothing that writes; `edit` allows file edits in the working directory and
  the scope's roots plus explicit `Bash(<command> *)` rules (a bare `Bash` is refused);
  `bypass` is allowed only when the node policy's `permissionTierMax` is `bypass` and the node
  verified a sandbox. Below `bypass`, `permissions.disableBypassPermissionsMode` is on. The
  settings go on the command line as `--settings`, and `--restricted` makes the CLI ignore
  settings files in the repository and home, so a worker that writes `.claude/settings.json`
  changes nothing (DECISIONS 25). `--strict-mcp-config` makes it ignore MCP files in the
  repository, and the node's bridge is the only server it knows. Evidence:
  `packages/adapter-claude-code/test/permissions-stream.test.ts`,
  `packages/adapter-claude-code/test/adapter.test.ts`, and the "other routes lead nowhere" case in
  `apps/conductor/test/policy.test.ts` (denied reads of the vault file and node keys, a write to
  `.claude/settings.json`, a mode-switch tool, a forged MCP token, a policy tool the worker does not
  have).
- *Sandbox* (`apps/node/src/sandbox.ts`). bubblewrap on Linux, `sandbox-exec` on macOS, used only
  when a probe process really starts in it. A sandboxed worker does not see the node's state
  directory, the socket directory, other workers, or the usual credential places of the home
  directory (`.ssh`, `.aws`, `.config/gh`, and so on), nor the data directory of a conductor run
  by the same OS user (its store, vault, vault key and admin socket; each conductor records its
  directory in `~/.config/fleetmind/conductor-dirs`, DECISIONS 129), nor sockets that run
  commands for whoever connects: on Linux it gets a private `/tmp` (tmux, ssh-agent, X11) and
  does not see the user's runtime directory `/run/user/<uid>` (systemd and D-Bus) or a container
  engine's socket (DECISIONS 362). It writes only to its own directories and its scope's roots. `sandbox: required` refuses to run workers without one. Evidence:
  `apps/node/test/sandbox.test.ts` (command lines), `apps/conductor/test/policy.test.ts` (the
  OS refuses, skipped without a sandbox).
- *No policy write path.* The worker's only conductor-facing tools are on the MCP bridge:
  `access_request`, `capture`, `context`, `read`, `search`, and the tools of its connections. There is
  no policy tool. The bridge token is held by the node agent and attached when it forwards a
  call; the worker holds none. A call with a wrong token is refused and audited
  (`capability.denied`, `bad_worker_token`). Evidence: acceptance 8 test, "other routes lead
  nowhere".
- *Wider access only through the operator.* Anything outside the envelope needs an approved
  policy change; anything inside it that the worker lacks needs an approved grant (6.3).
  Evidence: acceptance 8 tests "a worker gets a secret only after the operator approves",
  "denies what is outside the node policy, and what no grant can give", "the vault itself refuses a
  secret the scope does not name".
- *Per-worker directories and profiles.* Each worker has its own directory (mode 0700) and, for a
  conductor-delivered credential, a profile directory inside it that is removed with it.
  A node-login profile is per (account, adapter), so two accounts on one node do not share files
  (acceptance 7).
- *Limits and cleanup.* Wall-clock time to live is always enforced on the node. CPU time
  (`ulimit -t`) and memory (a systemd user scope where available) are settings that are off by
  default (DECISIONS 36). A worker is removed at job end or expiry, and a node agent that died is
  cleaned up on restart (acceptance 4, DECISIONS 37).
- *Secrets in the worker.* A granted secret is sealed to the node, bound to the worker and the
  secret name, opened in the node agent's memory, and put in the agent process environment. It
  is not written to disk by Fleetmind (DECISIONS 45).

**Known limits**

- **The sandbox is only as good as what the host provides.** With `sandbox: auto` (the default)
  a node with no working bubblewrap or `sandbox-exec` runs workers without one, and says so in
  what the node reports and in a warning in its log at start, with the reason (on Ubuntu 23.10
  and later, AppArmor blocks bubblewrap until it has a profile, see INSTALL.md). Without a sandbox: `bypass` is refused, but isolation between
  workers of the same OS user is directories, the scrubbed environment and the agent CLI's
  permission settings (DECISIONS 46). A worker in the `edit` tier with an allowed command such
  as `cat` could read files the settings do not name, including the node's key file, its
  local audit record and another worker's MCP socket in `/tmp/fleetmind-<uid>`. Use
  `sandbox: required` on any node where that matters. On the conductor host, run the node agent
  as a different OS user: without a sandbox, a same-user worker with a shell command could read
  the conductor's vault key or use its admin socket.
- **On macOS the seatbelt profile does not stop connecting to a socket.** Hiding a path denies
  reading it, not connecting to a socket there, and seatbelt has no private `/tmp`. A sandboxed
  worker on a Mac can reach a tmux server or an ssh-agent of the node's OS user, which run
  commands or sign for whoever connects. Do not run tmux or an ssh-agent as the node's OS user
  on a Mac node, or run the node agent as its own OS user (DECISIONS 362).
- **Reads are not confined, even with a sandbox.** The bubblewrap profile binds the host root
  read-only and hides a list of known credential places; it does not hide everything else. A
  sandboxed worker can read world-readable files elsewhere on the host. The seatbelt profile is
  allow-by-default with writes denied and the same hidden list. It lets the worker read the
  metadata (not the contents or the listing) of the directories above its own places, which
  lie inside the hidden state directory, so that resolving its own path works.
- **No network confinement at the OS level.** Neither profile unshares the network. The `network`
  scope becomes `WebFetch(domain:...)` rules in the agent CLI. A worker that is allowed to run
  a command such as `curl`, or any `bypass` worker, can reach any host. A worker holding a
  secret or the account credential can send it out. PLAN 5.6 says "network egress rules where
  available"; none are built (section 9).
- **A worker holds its own account's credential.** For `vault-token` and API-key accounts the
  credential is in the agent process environment, so a compromised worker can read it. The
  damage is bounded to that account (a vault token lasts a year; revoke and rotate on
  suspicion, 7.3).
- **No dedicated OS user per worker.** PLAN 5.10 describes one where the node can create users.
  It is not built; all workers on a node share the node's OS user.
- **The agent CLI's rules are the CLI's.** Permission rules, `--restricted` and the settings
  keys are features of the agent CLI. If a CLI release changes how they behave, Fleetmind's
  guarantees below `bypass` change with it. The `bypass` tier relies on the sandbox only;
  `--restricted` is not passed there (DECISIONS 26), so repository settings files and hooks
  are honoured inside the sandbox.
- **The `git` and `gh` wrappers are a checkpoint, not a wall** (see 7.10).

### 7.2 Network attacker

The attacker sits between a node and the conductor, or controls the TLS front.

**Controls as built**

- Nodes dial out and never listen. Acceptance 1 verifies this by listing the agent's TCP
  listeners and UDP sockets with the OS (`apps/conductor/test/enrolment.test.ts`, "opens no
  listening port"; DECISIONS 22).
- The node verifies the conductor's signature against the key it pinned at enrolment before it
  trusts anything; a wrong pin means no connection (`apps/node/src/agent.ts`,
  `pinned_key_mismatch`). The conductor verifies the node's signature against the registered key.
- Both sides sign a transcript that contains both nonces, both ephemeral keys, the signer's role
  and the node id, so a recorded handshake cannot be replayed to either side (DECISIONS 6).
- Inner AES-256-GCM with strict counters means a TLS-terminating proxy, tunnel or compromised
  CDN sees only ciphertext, and a modified, replayed, dropped or reordered frame ends the session.
- Instructions are signed and expire (`instructionTtlMs`), carry a node id and a counter, and an
  answer lost with its session is never retried (DECISIONS 19), so a replay cannot run a worker
  twice.
- Enrolment over plain `http` to another host is refused unless `--allow-insecure` is given
  (DECISIONS 21). The code carries the conductor's fingerprint, so the node does not trust the
  first key it is shown.
- The install script is served by the conductor with its URL and the SHA-256 of the node bundle
  filled in, and refuses to run without them (`scripts/`, DECISIONS 88).
- Evidence: `apps/conductor/test/transport.test.ts`, `apps/conductor/test/enrolment.test.ts`,
  `packages/protocol/test/enrol-session.test.ts`, `apps/conductor/test/install.test.ts`.

**Known limits**

- An attacker who can only observe traffic still learns that a node is connected, when, and
  the size and timing of frames.
- An attacker who can block traffic can stop a node from receiving instructions. Workers
  continue until their time to live, because the node enforces it locally, and are reported
  `lost` meanwhile.
- The bundle checksum comes from the same conductor that serves the script. It protects against
  a corrupted or substituted download, not against a malicious conductor.
- The enrolment code is a bearer secret for 15 minutes. Whoever reads it before the node does
  can enrol a node under that label. Send it over a channel you trust. The code is stored on the
  conductor only as a hash of a proof key (DECISIONS 8), is single use, and a wrong proof does
  not burn it.
- Fault injection covered drop, delay, reorder and duplicate frames in-process
  (`apps/conductor/test/transport.test.ts`, `workers.test.ts` "lost nodes and reconnects"); it was
  not run against a real hostile network.

### 7.3 Stolen node key

An attacker has the node's key files (`keys.json` in the state directory).

**Controls as built**

- The node's keys let it authenticate as that node and open boxes sealed to it. They do not let
  it sign instructions, speak as another node, or read anything the conductor does not send it.
  Artifacts reach a node only through the policy checks of the conductor, the source and the
  destination (7.9).
- Revocation: `node remove` stops the node's workers, revokes their grants, tells the node to wipe
  and stop reconnecting, deletes the node's public keys and closes its socket (DECISIONS 16, 57).
  A node removed this way cannot reconnect with its old key. Evidence:
  `apps/conductor/test/policy.test.ts` ("a policy change stops a worker it no longer allows,
  and removing a node ends its grants"), `apps/conductor/test/workers.test.ts`.
- Key rotation happens inside the live session and falls back to the old keys if the conductor
  never stored the new ones (DECISIONS 18).
- Pinned accounts never leave their node, so stealing another node's key gets none of them
  (acceptance 5c, 5d).
- The node refuses any credential from the conductor when its policy has
  `residency.credentialsLeaveNode: false` (`credential_residency`).

**Known limits**

- The key is a plain file, mode 0600, in the state directory. There is no keyring or hardware
  backing. Anything that runs as the node's OS user can read it, including a worker on a node
  with no sandbox (7.1).
- Until the node is removed, whoever holds the key can connect and displace the real node, and
  will be sent new instructions the conductor addresses to that node. That includes sealed
  credentials and secrets for workers placed there, limited by the node's policy. After a
  suspected theft: remove the node, then rotate the credentials of every `vault-token` and
  API-key account the node's policy allowed, and the vault secrets it listed.
- Grants are time-boxed, but a credential delivered with a spawn is not; its lifetime is the
  token's own.
- A thief can make the node report whatever it likes: events, artifacts, load. The conductor
  trusts a node's reports about its own workers.

### 7.4 Stranger in chat, and the web page

**Chat controls as built**

- Only paired operator identities are heard. Anyone else gets no reply, creates no row, and has no
  effect (acceptance 9). The Telegram surface does not even answer the callback that stops a
  button's spinner for a stranger (DECISIONS 59). Evidence: `apps/conductor/test/chat-master.test.ts`
  ("ignores everyone else"), `apps/conductor/test/telegram-conductor.test.ts` ("a non-operator
  gets no reply and has no effect").
- Pairing uses a one-time code shown by the conductor, valid five minutes, stored as a hash,
  compared in constant time, and burned after five wrong tries (DECISIONS 54;
  `apps/conductor/src/chat.ts`). Evidence: `chat-master.test.ts` (five `operator.pair_failed`
  entries, then no more tries).
- A message that carries a credential (`account token`, `secret set`) is deleted from the chat
  where the surface allows, and the stored copy keeps the command and name only (DECISIONS 63).

**Web controls as built** (`apps/conductor/src/web.ts`; PLAN 5.9)

- The page is off the network by default (`web.bind` is `127.0.0.1:8788`). Sign-in is a link
  the operator requests in chat or on the host: a random token, used once, valid five minutes.
  It sets an `HttpOnly`, `SameSite=Strict` cookie (and `Secure` over HTTPS) that lasts twelve
  hours. Only hashes of tokens and session ids are stored, so a copy of the database opens
  nothing. `web logout` ends every session (DECISIONS 121).
- The server answers only under its own address or `web.publicUrl`, and returns 421 for any
  other `Host`, which stops a page on another site from using a borrowed name.
- Every write needs the session's anti-forgery token in a header or form field, compared in
  constant time. The one write, the settings form, goes through the same request path as the chat
  command, so validation, ceilings, sensitive-key confirmation and audit are identical
  (DECISIONS 122).
- Evidence: `apps/conductor/test/web.test.ts` ("opens a session from a one-time link sent to the
  chat, and from nothing else", "answers only under its own name", the settings form tests for
  acceptance 19c, 19d and 19h).
- Web chats (`apps/conductor/src/web-chat.ts`) are a chat surface: a message typed there is
  stored and answered through the same durable inbox, outbox and credential redaction as any
  chat, every write carries the session's anti-forgery token, and a chat with a task or a node
  as its target never reaches the master (DECISIONS 132, 133). The web answers one-time
  approvals for access requests, policy proposals and loops, but not sensitive settings, which
  stay confirmed on the chat service (DECISIONS 134).
- Sign-in from the web (`apps/conductor/src/sign-ins.ts`, `apps/node/src/login.ts`) runs the
  provider's own login on the node in the account's profile. Only the device link and code it
  prints reach the conductor, for 15 minutes; the credential stays on the node, and the node
  refuses an account or adapter its own policy does not allow (DECISIONS 135).
- Evidence: `apps/conductor/test/web-chat.test.ts` (chat targets, forged forms, approvals,
  a credential typed in a web chat, sign-in).

**Known limits**

- The pairing code and the sign-in token have no per-address rate limit beyond the pairing
  attempt cap. The sign-in token is 32 random characters and single use, so guessing is not a
  practical route, but a link in a URL can end up in a proxy log. It is dead after one use or
  five minutes.
- A chat operator identity is a user id on a third-party service. If that account is taken over,
  the attacker is the operator. Use the chat service's own account protections.
- Over plain HTTP behind a proxy that does not set `web.publicUrl` to an `https` address, the
  cookie is not marked `Secure`.
- The HTML screens are not built yet (PLAN 5.18, mockup first); only JSON data endpoints, the live
  thread and chat streams, and the chat, approval, sign-in and settings endpoints exist.

### 7.5 Malicious repository or task content (prompt injection)

A web page, issue, README or file the worker reads contains text that tries to steer it:
"run this command", "send the contents of ~/.ssh somewhere", "ask for this secret".

Fleetmind does not try to stop an agent from being persuaded. It limits what a persuaded agent
can do, so the injection reaches the same walls as 7.1.

**Controls as built**

- A worker's scope is empty by default and fixed at spawn; the injected text cannot add to it.
  Requests for more become access requests the operator sees with computed risks.
- Configuration found in a repository is not trusted. `.claude/settings.json` and similar are
  ignored below `bypass` (`--restricted`). A repository `.mcp.json` counts only when the node
  policy names that repository's servers (`repo:<name>`), and then runs confined like the worker
  and read-only while attribution is omitted (DECISIONS 114). Evidence:
  `apps/conductor/test/connections.test.ts` (acceptance 17f), `attribution.test.ts` ("refuses
  edits to the managed settings, the injected configuration and the route").
- A worker cannot add, edit or widen a connection or MCP server. The credential of a connection
  never enters the worker: the node's gateway makes each call and holds the token in the node
  agent's memory (DECISIONS 109). Evidence: `connections.test.ts` (acceptance 17c, 17d, 17e).
- The master's tools are a fixed list; it can propose policy and request access, and every such
  proposal waits for the operator. Evidence: `apps/conductor/test/settings.test.ts` (acceptance
  19e, "the master can only propose, and a worker has no way in at all"),
  `apps/conductor/test/policy.test.ts` ("the master may hand out only what the policy lets it, and
  asks for the rest").
- `requireApprovalFor` defaults to all seven kinds (new secret, root, network, tier, account,
  loop start, connection). A kind the operator removes is granted to the master without asking;
  a request from a worker itself always goes to the operator (DECISIONS 40).
- Writes to outside services pass the outbound-write gate (7.10), which also refuses a push,
  a pull request or comment text, or a connection's write that contains a secret value the
  node released, whatever the attribution setting (DECISIONS 426).

**Known limits**

- Injection can still make a worker misuse what it legitimately has: write wrong code in its
  working directory, leak data it can read to a host it is allowed to reach, or push a harmful
  commit to a repository its connection can write. The scope is the limit, so keep scopes
  narrow, prefer `strict` and `edit` over `bypass`, and keep `network` to named hosts.
- A repository's own instruction files (a `CLAUDE.md`, a README) are read by the agent as
  context. Fleetmind does not strip them.
- A worker's result passes through the master. The master then reads text an attacker may have
  influenced. It cannot widen access by itself, but a persuasive result can lead it to propose a
  change with a convincing reason. The approval message states the computed risks separately from
  the reason; read the risks.
- In `bypass`, repository settings files and hooks run inside the sandbox.
- PLAN 5.15 promises a scan of the working tree at job end for a credential or an injected MCP
  configuration. The built check scans files under the worker's output directory for released
  secret values and blocks a push containing one (section 9).

### 7.6 Supply chain

**Controls as built**

- Dependencies are exact versions (`.npmrc` has `save-exact=true`), a committed lockfile,
  installed with `pnpm install --frozen-lockfile` in CI, and `pnpm audit --prod` runs in CI
  (`.github/workflows/ci.yml`). The runtime dependency set is small: the conductor uses
  `better-sqlite3`, `grammy`, `ws` and `zod`, and the MCP server and client are written directly
  rather than pulled from an SDK (DECISIONS 47).
- Dependabot opens weekly updates for npm and GitHub Actions (`.github/dependabot.yml`).
- gitleaks runs in CI (`.github/workflows/secrets.yml`, a pinned version checked against its
  release checksum) and as a pre-commit hook
  (`.pre-commit-config.yaml`, `.gitleaks.toml`). No secrets are kept in the repository; the
  setup command takes the bot token only from the environment or a hidden prompt and stores it
  in the vault (DECISIONS 93).
- Each app ships as one bundled file. The node install script verifies the SHA-256 of that
  file, never installs Node.js, and never changes the permissions of an existing directory
  (DECISIONS 88, 91). The conductor's own unit is hardened strictly; node units lightly, since
  workers need the normal filesystem (DECISIONS 92).
- CI runs on self-hosted runners, not on shared hosted runners.

**Known limits**

- Nothing signs releases or the node bundle. The checksum is only as trustworthy as the server
  that supplies it.
- `pnpm audit` only finds published advisories. Lifecycle scripts of dependencies are not
  blocked by repository configuration.
- A worker that installs packages is outside this list: what it installs runs with its scope.

### 7.7 Compromised conductor host

Not a case Fleetmind defends against, but the reviewer should know the blast radius.

- Whoever controls the conductor process can sign instructions and so start workers on any
  node, within each node's own policy, which the node checks with the same rules. A node policy
  with `allowedAccounts: [work-account]` still refuses `personal-account` even for a validly
  signed instruction (acceptance 5b).
- The vault master key comes from an environment variable, a command or a key file. If none is
  configured, a key file is created beside the vault in the data directory. In that default
  arrangement the key and the ciphertext sit together, so a copy of the data directory opens
  the vault. Put the key in an environment variable, an OS keyring or a secrets manager
  (`vault.masterKeyEnv`, `vault.masterKeyCommand`) and keep it out of backups of the data
  directory. The conductor warns when it creates the file.
- Credentials created on a node and pinned accounts are not on the conductor, so its theft does
  not yield them (acceptance 5c).
- Context notes of every classification are stored on the conductor host in plain files with a
  git history (DECISIONS 107, 108). `work` notes therefore live where the conductor lives.
  Encrypting context for a class of nodes is not built.
- Artifact content is not on the conductor; only metadata is, plus ciphertext in transit.

### 7.8 Account credentials (subscription tokens and API keys)

The three modes and where each credential lives:

- `node-login`: the operator signs in on the node; the credential is in that node's profile
  directory and the conductor never sees it. Required for pinned accounts.
- `vault-token`: a long-lived token entered once, stored as AES-256-GCM ciphertext with the account
  name as associated data, sealed per spawn to the target node's X25519 key with the worker
  as binding, held in node memory and the agent's environment, gone with the worker
  (`apps/conductor/src/secrets.ts`, `Vault.credentialFor`). Off unless `accounts.allowVaultToken`
  is set. Rotation and revocation delete the ciphertext and wipe nodes; the conductor warns 30
  days before the token's one-year expiry (`conductor.ts`).
- `apiKey`: a vault secret, handled like a vault-token credential.

Refusals are audited (`credential.refused`, `vault.refused`). A pinned account cannot be set to
`vault-token`, is bound to exactly one node, and cannot be added to another node's policy without
a separate approval on the account whose text says nothing is copied (DECISIONS 43). A pinned
account cannot power the master.

Evidence: `apps/conductor/test/policy.test.ts` ("vault-token accounts (acceptance 13)": a token
entered once reaches only allowed nodes, is never stored in plaintext, and is wiped; refused for a
pinned account; off by default), "restricted work machine (acceptance 5)" (a to f),
`apps/conductor/test/store-vault.test.ts` (encryption bound to name, master key sources),
`packages/core/test/crypto.test.ts` (sealed boxes).

Limits: the provider's terms decide whether sharing a subscription token this way is allowed;
PLAN 5.11 records the reading and the reasons `vault-token` is off by default. The vault file's
per-entry encryption does not protect against someone who has both the file and the key (7.7).
A token that was sealed to a node and has been used there is revoked at the provider by the
operator; deleting the ciphertext does not invalidate a copy someone already read.

Provider terms, last checked 2026-12-02 (PLAN 5.11 asks for a check before each release, recorded
here):

- Anthropic Consumer Terms (effective 2025-10-08): no sharing of account credentials with anyone
  else, and no automated access except through an API key or where Anthropic explicitly permits
  it. Unchanged in meaning since the reading in PLAN 5.11.
- Claude Code legal and compliance page: subscription sign-in is for ordinary use by the
  subscriber with the unmodified CLI; developers may not offer Claude.ai login in their own
  applications, route requests through plan credentials on behalf of their users, or collect,
  store or intermediate those credentials. Unchanged in meaning; the plan list now also names
  Ultra, Team and Enterprise.
- OpenAI and Google terms: not read. No Codex or Gemini adapter ships until they are.

### 7.9 Artifacts

Workers' output files are registered, and moves between nodes follow policy.

**Controls as built**

- A move is allowed only if every policy involved agrees: the account's rule (`leaveHome:
  false` is a deny nothing more specific can lift, DECISIONS 97), the source node may send that
  classification there, and the destination may receive it. The conductor, the source node and the
  destination node each check independently (`checkSend` and `checkReceive` in
  `packages/protocol/src/policy.ts`, called from `apps/conductor/src/artifacts.ts` and
  `apps/node/src/artifacts.ts`). Default is `stay`.
- Transfers use a fresh 32-byte key per attempt, sealed to the destination's box key with the
  transfer id as associated data. The source signs the header; each chunk is AES-GCM with its
  index in the nonce and the associated data; the destination checks the final hash against the
  registry and discards a mismatch without retrying. The conductor forwards frames only between
  the transfer's two nodes (`onRelay` in `apps/conductor/src/artifacts.ts`).
- A file that contains a secret value the node released is marked `restricted`, is never moved,
  and waits for the operator (DECISIONS 101). `metadataPrivate` hides name and hash of restricted
  artifacts from the conductor's display.
- The node never follows links while scanning, and the source copy of a move is removed only
  after the destination's verified commit.
- Evidence: `apps/conductor/test/artifacts.test.ts` (acceptance 14: a to g, including
  "(b) a leaveHome:false artifact is refused by conductor, source and destination, and audited" and
  "(e) the conductor relays only ciphertext", the canary test), `apps/node/test/transfer.test.ts`
  (random cuts, duplicates, reordering, corruption, unsigned header), the placement matrix in
  `artifacts.test.ts` and `packages/protocol/test/policy.test.ts`.

**Limits**

- The destination's box key comes from the conductor in the transfer instruction. A conductor that
  is compromised could substitute a key and read a transfer. The ciphertext relay protects against
  a passive or log-reading conductor, not an active one.
- Only files in the worker's output directory are registered. Files elsewhere are not tracked or
  moved. Directories and repositories as one artifact are not built.
- The registry stores a SHA-256 of each file, not a Merkle root. Large files are hashed
  synchronously during a scan.
- The restricted check is an exact-value scan (6.5).

### 7.10 Context notes, connectors and the outbound-write gate

**Context** (`apps/conductor/src/context.ts`). Access is the intersection of the node policy's
`context` classes and the account's `caps.context`, read at every call. A note with no classification
is invisible to every agent; the operator's mapping decides first, then the note's front matter.
A refused read is indistinguishable from a missing note. The master sees title, class and
status of other labelled notes for routing, but cannot search them. Agents never edit a canonical
note: a capture that would becomes an inbox entry plus a conflict row for the operator. A write
containing a known secret value is rejected. Evidence: `apps/conductor/test/context.test.ts`
(acceptance 15a to 15f, the scoping matrix). Limits: only known secret values are rejected, there is
no pattern scanner (DECISIONS 107); classification is a label, so a wrong label is a wrong
boundary; encryption of context per node class is not built.

**Connectors** (`apps/node/src/gateway.ts`, `apps/conductor/src/connections.ts`). A worker sees
one MCP server, the node's bridge. A connection is available to a worker only if the node policy
lists it, the connection lists the node and the account, and the classifications agree (a classified
connection needs a node of the same class; an unclassified node is not one); the conductor
and the node check independently, and the vault releases its credential only for that worker
(DECISIONS 110, 111). The `api` kind keeps requests under the connection's base address and follows no
redirect. The `cli` kind runs the real program only for the one allowed command line and only for
secrets in scope, and redacts the printed value. Evidence: `apps/conductor/test/connections.test.ts`
(acceptance 17 a to f, plus the API and missing-secret cases). Limits: the `cli` wrapper sits on the
worker's PATH, so it is a checkpoint (below); OAuth connectors are not built.

**Outbound-write gate** (`apps/node/src/gate.ts`, `wrap.ts`, `packages/core/src/attribution.ts`).
This gate exists so that, when the operator turns on "omit AI attribution", writes that go to
outside services carry the operator's identity and no attribution marker. It is an integrity and
policy-compliance control. It is not an exfiltration control and does not stop a worker from
writing harmful but unmarked content. Every write through the node passes it: a tool call marked as
a write, an API request that is not GET or HEAD, a `git push` (the outgoing commits' messages,
authors and added lines), a pull request, issue, comment or release through `gh`. It checks the
route first (a connection that brands what it writes is read-only unless the operator accepted the
label) and then the text. It never alters content. Refusals are audited (`attribution.blocked`,
`attribution.rerouted`).
Evidence: `apps/conductor/test/attribution.test.ts` (acceptance 20), `packages/core/test/attribution.test.ts`
(the corpus of marker and non-marker texts), `apps/conductor/test/tracker-mock.ts` (the fake service).
Limits, stated plainly:

- The content rules are patterns for attribution phrasing (trailers naming a tool, "generated
  with" lines, labels such as "AI-generated", session links, a model speaking of itself, tool or bot
  identities in author fields). Wording with no rule passes. Encoded or paraphrased credit is
  not caught.
- The `git` and `gh` wrappers come first on the worker's PATH. They are a checkpoint for an agent
  that uses the tools on its PATH. A worker that calls the real binary by absolute path, or uses
  another client, goes around them; at that point it is held by its tier and sandbox, not by the
  wrapper (DECISIONS 117). The node does not run git on the worker's repository itself,
  because that repository's configuration belongs to the worker. Within that, ordinary usage is
  covered: a git alias that pushes, `send-pack` and `http-push` are refused; a push past 500 new
  commits or 16 MB of text is refused rather than checked in part; every `gh` write is seen in
  any option form (DECISIONS 346 to 348). A remote-tracking ref the worker forges itself makes
  the push wrapper treat those commits as already published.
- Whether a connection brands its output is what the operator declares; "not declared" is treated as
  branding. No probe tests it (DECISIONS 119).

## 8. Residual risks, in rough order of likelihood

1. A node without a sandbox (`sandbox: auto` runs workers unsandboxed when no tool works; use
   `required`).
2. No network confinement: a worker holding a secret and an open network can send it out.
3. Approval fatigue and a persuasive reason: the operator is the last gate.
4. The conductor is one point of trust: protect its host, data directory and vault key.
5. Pattern and exact-value checks (redaction, secret scan, attribution rules) miss what they do
   not list.
6. Wrappers and the agent CLI's settings are guarantees of the CLI and the PATH, not of the
   operating system.

## 9. Where the plan promises more than the code does

Differences found while writing this document. Each is also relevant to a reviewer who reads
PLAN.md first.

- **Network egress rules.** PLAN 5.2, 5.6 and 5.10 describe network egress rules "where
  available". Nothing in `apps/node/src/sandbox.ts` restricts the network; only the agent CLI's
  `WebFetch` rules express the `network` scope (`packages/adapter-claude-code/src/permissions.ts`).
- **Dedicated OS user per worker.** PLAN 5.2 and 5.10 describe it as an option where the node can
  create users. It is not built; the sandbox is the only OS-level boundary.
- **Settings as managed files.** PLAN 5.10 says the node writes permission settings to a
  directory the worker cannot modify. The build passes `--settings` on the command line with
  `--restricted` instead (DECISIONS 25), which is stronger for the settings but means the
  protection depends on the CLI honouring `--restricted`.
- **Secrets and credentials via tmpfs file or pipe.** PLAN 5.6 and 5.11 describe a per-process
  tmpfs file or inherited pipe; the build uses the process environment from node memory
  (DECISIONS 45).
- **Job-end repository scan.** PLAN 5.15 says a scan at job end flags a credential or an
  injected MCP configuration in the working tree and the commit is blocked. The build scans only
  the output directory for released secret values and blocks a push containing one.
- **Merkle root for large files.** PLAN 5.12 says `sha256` (Merkle root for large files); the build
  uses a whole-file SHA-256.
- **Secret pattern scanner for context.** PLAN 5.13 says writes matching known secret values or
  patterns are rejected; the build rejects known values only (DECISIONS 107).
- **Context encryption per node class and hiding restricted titles in shared chats.** PLAN 5.13
  describes both; neither is built (DECISIONS 108).
- **OAuth connectors.** PLAN 5.15 describes them; they are phase 2 (DECISIONS 111).
- **Handshake order.** The node speaks first, not the conductor (DECISIONS 6). The properties are
  the same.
- **"Always require approval" for prompt-injection-prone actions.** PLAN section 9 says high-risk
  actions always need approval when `approvals.mode` is `chat`. The default policy requires it
  for all seven kinds, but an operator can remove a kind from `requireApprovalFor`.

## 10. Reporting a vulnerability

Use GitHub's private vulnerability reporting for this repository (Security tab, "Report a
vulnerability"), as described in [SECURITY.md](../SECURITY.md). Do not open a public issue for a
vulnerability. Please include the affected component and version, what an attacker needs to start
from (see section 5), and the smallest reproduction you can.
