# Website copy: fleetmind.dev

Copy for the landing page. Claims and their limits come from [POSITIONING.md](POSITIONING.md);
when the two disagree, that file wins and this one is fixed.

The home page stays short: each section is a teaser of a headline, two or three sentences and
one link to a page that goes deeper. Pages it links to: `/how-it-works`, `/security`,
`/compare`, `/docs`, `/roadmap`.

## Page settings

- **Title:** Fleetmind: one chat to run AI agents on every machine you own
- **Description:** Open-source conductor for AI coding agents. One master in one chat runs work
  on all your machines, each under its own rules and accounts. Self-hosted.
- **Social preview title:** One chat. Every machine. Your rules.
- **Social preview text:** Fleetmind runs AI coding agents across the machines you own, from one
  conversation. Open source, self-hosted.

## Navigation

Logo · How it works · Security · Compare · Docs · GitHub · **Get started**

## Hero

**Eyebrow:** Open source · Self-hosted · AGPL-3.0

**Headline:** One chat. Every machine. Your rules.

**Text:** Fleetmind is a conductor for AI coding agents. Tell one master what you want. It runs
the work on the machine that fits, under the accounts and limits you set for that machine.

**Primary button:** Get started
**Secondary button:** See how it works

**Line under the buttons:** Runs on Linux and macOS. Works with Claude Code today.

**Picture:** the real web app, not an illustration. The chat with the master on the left; on
the right, three machines with the tasks running on them. One picture per theme, swapped with
the visitor's theme.

**On a phone:** the headline, one line and one button.

- Headline: One chat. Every machine. Your rules.
- Line: Run AI coding agents on all your machines from one conversation.
- Button: Get started

**Other headlines to test:** "Your machines, one conversation." and "One mind for your fleet."

## Three facts under the hero

- **No ports opened.** Your machines dial out to the conductor.
- **Nothing allowed by default.** A new machine does nothing until you set its rules.
- **An answer in seconds.** Every message is acknowledged within 5 seconds, whatever is running.

## The problem

**Headline:** One bot per server gets old fast

**Text:** Run agents on more than one machine and the chores pile up.

- A separate bot, terminal or session for every machine.
- The same approval, asked again on each one.
- The wrong account on the wrong machine, because that is what was signed in there.
- A long task that holds the chat until it is done.

## One chat for every machine

**Headline:** Say it once. The master finds the machine.

**Text:** You talk to one master. It opens a task, picks a machine that is allowed to run it and
has room for it, and starts a short-lived agent session there. Want a specific machine? Name it,
or open a chat with that machine directly.

**Link:** How placement works

## Rules for each machine

**Headline:** The work account stays on the work machine

**Text:** Every machine has a policy: which accounts may run there, which folders and secrets
agents may use, how many may run at once. A work machine can be limited to the work account, and
that account's sign-in never leaves it. The conductor checks the rule, and so does the machine
itself.

**Link:** How policies work

## A chat that never blocks

**Headline:** A chat that keeps answering

**Text:** Work runs in threads, never in the main chat. Send the next request, a correction or
"stop that" while three jobs are running, and each lands where it belongs. Messages are saved
before they are answered, so a crash loses none of them.

**Link:** How the chat stays free

## You stay in control

**Headline:** Agents can ask. Only you can allow.

**Text:** No agent can give itself a new secret, a wider folder or another account. It can only
ask, and the request arrives in your chat with what, why and for how long. Every approval,
refusal and change is written to an audit log that shows tampering.

**Link:** Read the security model

## Continuous mode

**Headline:** Hand it a backlog

**Text:** Point a loop at a task list, a checklist file or a repository's issues. It works
through them one at a time, waits when you hit a usage limit or a machine runs low on memory,
and sends you a report once a day.

**Link:** How loops work

## Files and context

**Headline:** The work remembers where it was

**Text:** Every file an agent produces is registered: what it is, which job made it, which
machine holds it. Each job leaves a handoff note, so the next agent picks up from there, even on
another machine. Work notes are shown only to agents on work machines.

**Link:** Artifacts and shared context

## Attribution

**Headline:** Published as you

**Text:** Your commits, pull requests and comments carry your name and nothing else. Fleetmind
keeps tool signatures out of what it publishes for you. It is on by default, wherever an agent
writes on your behalf.

**Link:** How attribution is handled

## How it works

**Headline:** From nothing to a working fleet in five steps

1. **Start the conductor** on one machine you own, with Docker or Node 22, and pair your chat.
2. **Add your machines** with one command each. They dial out and open no port.
3. **Set the rules** for each machine: which accounts may run there, what agents may touch.
4. **Ask in plain language.** The master acknowledges in seconds and starts the work where it
   fits.
5. **Get the result** in the chat. Approve what needs approving. Files and notes are kept.

**Button:** Read the install guide

## Compare

**Headline:** How Fleetmind compares

**Text:** Other tools run agents from a chat too, and some do more than Fleetmind in places.
Here is where it differs, and where it does not.

Checked against each project's documentation on 1 December 2026.

| | Fleetmind | OpenClaw | OpenBot | Claude Code Remote Control |
|---|---|---|---|---|
| A coordinator places work across your machines | Yes | Yes | You pick the server | You pick the session; a coordinator is in beta |
| A rule for which account runs on which machine | Yes | Not documented | Not documented | Not documented |
| Tool signature on your commits | Left out by default | No setting documented | Added by default; a switch removes it | Added by default; settings remove it |
| Licence | AGPL-3.0 | MIT | Source-available, non-commercial | Proprietary |
| Native phone apps and voice | Not yet: an installable web app and Telegram | Yes | Yes | Phone apps; voice in the terminal |

**Link:** See the full comparison

## Who it is for

**Headline:** Built for people who run more than one machine

- You have a server, a desktop and a laptop, and one coding agent you trust.
- You have a work account and a personal one, and they must never mix.
- You would rather wake up to finished tasks than sit through each one.
- You want your machines and your sign-ins to stay yours.

## Open source

**Headline:** Open source, and it stays on your machines

**Text:** Fleetmind is licensed under AGPL-3.0, with a commercial license for organisations that need one. You host it; there is no service to sign up
for and nothing is sent to the project. It is early: the first version is built and tested, and
the first release is on its way.

**Buttons:** View on GitHub · Read the roadmap

## Questions

**Is Fleetmind a hosted service?**
No. You run it on your own machines. There is no account with the project.

**Which agents does it run?**
Claude Code today, through the official CLI. Other agent CLIs plug in through an adapter
interface and are planned.

**Do I need an API key?**
No. Use your subscription, signed in on the machine, or an API key kept in the vault. You choose
per account. Use each subscription within its provider's terms.

**Do I have to open ports?**
Not on your machines; they dial out. The conductor needs one HTTPS address they can reach.

**What if something crashes?**
Messages are saved before they are answered, and agents keep running on their machines. After a
restart the conductor picks every task up again.

**Is there a phone app?**
The web app installs on a phone and sends notifications for approvals and finished tasks.
Telegram works too.

**Can my team use it?**
It is built for one person today.

## Closing

**Headline:** One mind for your fleet.

**Text:** Set it up on one machine, then add the rest with one command each.

**Primary button:** Get started
**Secondary button:** Star on GitHub

## Footer

Fleetmind · Open source under AGPL-3.0 · Docs · Security · Roadmap · GitHub

## Notes for building the page

- **Before the first release**, the primary button is "Follow on GitHub" and the line under the
  hero buttons reads "Early: the first release is on its way." Switch both when the release is
  out and the install guide is final.
- **Show the real product.** Screenshots of the web app in both themes. No robots, brains,
  glowing networks or other stock pictures of "AI".
- **Nothing invented.** No testimonials, user counts, company logos or performance numbers until
  they exist. The only numbers on the page are ones the product guarantees.
- **The comparison carries its date** and is re-checked before each release. It names another
  product only for a fact that product's own documentation states, with no links and no quotes.
- **Write plainly.** Sentence case. No exclamation marks. Say "machine" where the docs say
  "node". Avoid: swarm, AI employees, autonomous workforce, revolutionary, effortless.
- **English first**, with every string in one place so that translations can follow.
- **Both themes are equal.** Check every section in light and in dark before shipping.
