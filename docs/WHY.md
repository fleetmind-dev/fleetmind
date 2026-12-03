# Why Fleetmind exists

Agent CLIs are good at working on one machine with one person watching. Running agents across several machines, accounts and projects exposes problems that no single-machine tool is built to solve. This page lists them and how Fleetmind's design answers each. It describes general categories, not any particular product's flaws.

## 1. Approvals do not follow you across machines

Interactive agent sessions ask for permission per machine and per session. Configure one machine and the next still asks. Messages relayed from another session are, correctly, not accepted as the operator's approval (this is a safety feature of the agent CLI's permission model, not a bug).

**Fleetmind:** trust is established once, when a node is enrolled. Workers run as non-interactive processes whose permission settings come from a signed policy and an OS sandbox, so no prompt fires on the node. The operator approves only changes of scope (a new secret, wider access, a new account on a node), in one place.

## 2. One login per subscription per machine

Each subscription normally has to be signed in on every machine that uses it.

**Fleetmind:** sign in once; the credential is stored encrypted and delivered only to the node running a worker bound to that account. Accounts that must never leave a machine (for example a work account) can be pinned to it. Terms of each provider apply: use your own accounts through the official CLIs, or use API keys.

## 3. Usage limits are invisible and unshared

Several agents on one subscription can burn a rolling or weekly limit unnoticed.

**Fleetmind:** per-account caps, limit detection, a concurrency bound per account, backoff, and a daily usage report.

## 4. One bot per server, no single point of control

Tools that run an agent per server leave you talking to each separately.

**Fleetmind:** one master you talk to. It spawns short-lived workers on whichever node fits, within that node's policy, and you can open a chat with the master, a task, or a chosen machine.

## 5. Machines get overloaded

Agent sessions use real memory, and a few too many can freeze a host.

**Fleetmind:** nodes report load and free memory; placement avoids loaded nodes, and nodes can be paused with work moved elsewhere.

## 6. The chat blocks while work runs

If the assistant you talk to is also the one doing the long job, you wait.

**Fleetmind:** the master only triages. It acknowledges in seconds and hands work to threads, survives crashes without losing a message, and stays available under usage limits.

## 7. Everything is tied to one vendor or one machine

**Fleetmind:** a provider adapter interface (Claude Code first, others later), nodes that connect outbound with no open ports, and a shared context so workers on different machines see the same project knowledge.

## 8. Access should be explicit and auditable

**Fleetmind:** policy per node, scoped and time-boxed secrets, workers that cannot widen their own access, and a tamper-evident audit log.

## What Fleetmind does not solve

Provider usage limits still exist; Fleetmind measures and paces them. Provider terms still apply. Multi-user hosting is out of scope for now.
