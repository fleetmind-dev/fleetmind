# Proposed README intro

A replacement for the top of `README.md`: everything from the title down to, and including,
the list of what Fleetmind gives you. The sections below it (getting started, documentation,
scope, development) stay as they are.

It is a proposal on purpose. The README is being rewritten on the milestone branches, so this
file avoids a conflict; apply it there once those are merged. Wording and limits follow
[POSITIONING.md](POSITIONING.md).

```markdown
# Fleetmind

**One chat. Every machine. Your rules.**

Fleetmind is an open-source conductor for AI coding agents: one chat that runs work on every
machine you own, each machine under its own rules and its own accounts.

> Status: **early**. The MVP is built and tested; there is no release yet.

You talk to one **master**, in Telegram or in the web app. It does no work itself: it opens a
**thread** and starts a short-lived **worker** (an agent session, Claude Code first) on a machine
it picks, inside that machine's **policy**. Each machine runs a small **node agent** that dials
out, so no ports are opened. The worker does the job, reports back in the chat and is cleaned
up.

## Why

Run agents on more than one machine and you end up with a bot per server: each signed in to
whatever account was set up there, each asking for approval on its own, none knowing what the
others did. Fleetmind gives you:

- **One chat for every machine.** Say it once. The master places the work on a machine that is
  allowed to run it and has room for it, or on the one you name.
- **Rules per machine.** A node policy says which accounts may run on a machine and what agents
  may touch there. Example: on `work-pc` only `work-account` runs, its sign-in never leaves that
  machine, and a personal account is refused by the conductor and by the node.
- **A chat that never blocks.** Every message is stored and acknowledged within seconds, and
  work runs in threads. Kill the master or the whole conductor mid-conversation and nothing is
  lost or sent twice.
- **Nothing widens its own access.** The master and the workers can only ask. Requests reach
  you in the chat, and only your approval changes a policy or releases a secret.
- **Work that carries on.** Continuous mode works through a task list, a checklist file or a
  repository's issues. Files are tracked and moved between machines encrypted, handoff notes
  follow a project from one machine to the next, and MCP servers and APIs are connected once.
- **Published as you.** Omit AI attribution is on by default: commits, pull requests and
  comments go out under your name, through a gate that blocks tool signatures.

## How it works

1. **Start the conductor** on one machine you own (Docker or Node 22) and pair your chat.
2. **Add your machines** with one command each. A new machine allows nothing.
3. **Set the rules** for each machine and sign each account in where it belongs.
4. **Ask in plain language.** The master acknowledges in seconds and starts a worker where it
   fits.
5. **Get the result** in the chat, approve what needs approving, and find the files and notes
   the job left behind.

## How it compares

Other tools run agents from a chat as well, and several are ahead of Fleetmind on chat apps,
native phone apps, voice and the number of agents they drive. Fleetmind is narrower: rules per
machine, accounts that stay where you put them, and a chat that keeps working whatever the
agents are doing. The comparison, with its date and its sources, is in
[docs/positioning/POSITIONING.md](docs/positioning/POSITIONING.md).
```
