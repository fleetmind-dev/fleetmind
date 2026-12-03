# Fleetmind

> Status: **early**. v1.9.0 is the first release: every planned feature up to v1.9 is built and
> covered by automated tests. A few steps are not yet verified on real machines (see
> [Known limitations](#known-limitations)).

One chat where you talk to one **master**. The master runs agent work on every machine you own
through **node agents**: a VPS, a laptop, a desktop, any Linux or macOS box. Nodes connect
outbound, so no ports are opened.

You do not create a bot for each job. You say what you want; the master opens a **thread** and
spawns a short-lived **worker** (an agent session, Claude Code first) on a node it picks, within
that node's **policy**. The worker does the job, reports back in the chat and is cleaned up.

## Features

- One master chat that never blocks, on Telegram and an installable web app, with voice
  messages, action cards and themes; interface in English, Portuguese and Spanish.
- Node agents on Linux and macOS (Windows inside WSL) with one-command enrolment, a policy
  per node, accounts bound to nodes, and placement by RAM and load.
- Short-lived Claude Code workers, continuous mode, scheduled tasks retried until a capable
  node can take them, shared context, artifacts moved between nodes.
- Vault, approvals, audit log, redaction and the Omit AI attribution option.
- Pause a node and move its work, move the master to another machine, encrypted backups with
  restore on a fresh machine.
- Connections page with custom MCP servers, account sign-in from anywhere, usage per account,
  default model and effort per account, node and project.
- Set a machine up once: start at boot, never sleep, agents use your logged-in browser, and a
  readiness check with a remote fix.

## Quick start

```sh
git clone https://github.com/fleetmind-dev/fleetmind && cd fleetmind
docker compose run --rm conductor setup       # answer the questions (or Node 22, see INSTALL)
docker compose up -d
docker compose exec conductor fleetmind web   # a one-time link to the web UI
```

Then send `node add <name>` in the chat and run the printed command on that machine.
Everything else is in [docs/INSTALL.md](docs/INSTALL.md).

## Documentation

- [docs/PLAN.md](docs/PLAN.md): architecture, data model and acceptance criteria.
- [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md): threats, controls and their limits.
- [docs/ADAPTERS.md](docs/ADAPTERS.md): writing an adapter for another agent CLI.
- [docs/DECISIONS.md](docs/DECISIONS.md) and [docs/PROGRESS.md](docs/PROGRESS.md): how it was built.
- [docs/E2E.md](docs/E2E.md): the manual run on two real machines before a release.
- [docs/ROADMAP.md](docs/ROADMAP.md): what each version ships.

## Roadmap

v1.0 (the MVP) to v1.9 are built and released as v1.9.0. Translated docs, more agent adapters,
multi-user and native Windows are planned. See [docs/ROADMAP.md](docs/ROADMAP.md).

## Known limitations

These parts are covered by mock tests only and not yet verified on real machines in the
[docs/E2E.md](docs/E2E.md) run:

- the Telegram steps that need a user session (pairing with Start, and steps 6, 21 and the link
  preview part of 18);
- keeping a Mac awake with `pmset`;
- the Windows power plan with `powercfg.exe`;
- agents using your logged-in browser through Playwright MCP's extension mode with a real token.

Why it exists: [docs/WHY.md](docs/WHY.md), the problems of running agents across machines and how the design answers each.

## Scope

Your own machines, one operator. Multi-user is designed for, not built. Use each subscription in
line with the provider's terms (your own accounts, official CLIs, no sharing); API keys are
always the safest option.

## Development

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

Tests never use a real subscription: agents are scripted stubs. See
[CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report
vulnerabilities as described in [SECURITY.md](SECURITY.md). Fleetmind is open source
under the [GNU AGPL v3](LICENSE); a [commercial license](COMMERCIAL.md) is available for
organisations that do not want AGPL obligations.
