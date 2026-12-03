# Installing Fleetmind

Draft. This guide covers the conductor (one per fleet) and the node agent (one per machine).

You need Node.js 22 or newer on every machine, or Docker for the conductor.

## 1. The conductor

The conductor needs one HTTPS address that your machines can reach, for example
`https://conductor.example.com`. Put a TLS front in front of it: a reverse proxy (Caddy,
nginx) or a tunnel. Nodes only make outbound connections to it.

### With Docker

From a checkout of the repository:

```sh
git clone https://github.com/fleetmind-dev/fleetmind && cd fleetmind
docker compose run --rm conductor setup   # answer the questions
docker compose up -d
```

The data (database, vault, configuration) lives in the `fleetmind-data` volume. The conductor
answers nodes on `127.0.0.1:8787` of the host and serves the web page on `127.0.0.1:8788`.
Run admin commands inside the container:

```sh
docker compose exec conductor fleetmind status
```

The image does not include a coding CLI for the master. Without one, the conductor still runs
the command layer, nodes and workers; set `master.account` once you add a CLI to the image.

### Without Docker

The conductor's SQLite module is compiled during install, so this machine also needs Python 3,
`make` and a C++ compiler (on Debian or Ubuntu: `apt install python3 make g++`), and `git` for
the context store's history and the git backup target. Nodes need none of these.

```sh
pnpm install --frozen-lockfile
pnpm build
node apps/conductor/dist/fleetmind.mjs setup
node apps/conductor/dist/fleetmind.mjs serve
```

`deploy/fleetmind-conductor.service` is a systemd unit for this layout, with the steps to
install it in its comments.

### First-run setup

`fleetmind setup` asks:

- whether to use a Telegram bot, and its token;
- `approvals.mode`: where secret and access requests are approved (`chat`, `cli`, or `off`
  to refuse them);
- whether to serve the web status page;
- the public URL and the listen address.

It writes `config.yaml` with no secrets in it. The bot token goes to the conductor's encrypted
vault. It comes from the environment variable `FLEETMIND_TELEGRAM_BOT_TOKEN` if set,
otherwise setup asks for it without showing what you type.

Every question has a flag, so setup can run unattended:

```sh
FLEETMIND_TELEGRAM_BOT_TOKEN=... fleetmind setup --yes \
  --public-url https://conductor.example.com --listen 127.0.0.1:8787 \
  --telegram --approvals chat --web
```

Run `fleetmind setup --help` for the full list. Setup does not replace an existing
`config.yaml` unless you pass `--force`.

The vault is encrypted with a master key. By default it is a key file in the data directory.
Keep a copy of that key apart from backups of the data directory, or give the key through
`FLEETMIND_VAULT_KEY` or a command instead (see `config.example.yaml`).

### Pair your chat

With the conductor running:

```sh
fleetmind pair
```

It prints a code. Send `/pair <code>` to your bot within 5 minutes. Messages from anyone else
get no answer.

### Connect Telegram from the web

You can skip Telegram in setup and add it later from the web. Sign in with `fleetmind web`
and open Settings › Connections › Connect Telegram:

1. **Create a bot in BotFather.** Open BotFather from the dialog and send `/newbot`, with the
   suggested name and username or your own.
2. **Paste the token**, or forward BotFather's whole message; the token is picked out of it.
   Check token: the conductor validates it, sets the bot's command menu and description and
   starts listening. A bad token is refused with the reason.
3. **Pair your chat.** Open in Telegram and press Start. The link works once, for 5 minutes;
   Pair another on the Telegram page makes a new one.

The same flow is in the API (`POST /api/surfaces/telegram/connect` with the token, then the
`pairLink` it returns) and as an action card the master can put in the chat.

The token is kept in the conductor's vault and the bot starts again with the conductor.
Disconnecting forgets the token. A token given through `FLEETMIND_TELEGRAM_BOT_TOKEN` is used
instead and cannot be changed from the page. Telegram's managed bots need a bot you already
have, so creating the bot in BotFather is the one step left to you.

### Voice messages

Voice notes sent to the bot (and recordings from the web composer) can be transcribed and
handled like typed text. Pick a speech-to-text provider in the config file and turn it on:

```yaml
voice:
  stt: whisper-local            # or http, or none
  whisperCommand: ["/usr/local/bin/transcribe", "{file}"]   # prints the transcript
  tts: piper-local              # spoken replies; or http, or none
  piperCommand: ["/usr/local/bin/speak", "{file}"]          # text on stdin, writes {file}
  piperFormat: ogg              # ogg (Opus) shows as a voice note in Telegram
  http:                         # for stt: http or tts: http (an OpenAI-compatible API)
    url: https://speech.example.com/v1
    keySecret: SPEECH_API_KEY   # a vault secret
surfaces:
  telegram:
    voiceReplies: on-voice      # off, on-voice (answer voice with voice) or always
```

`{file}` is the audio file. A local recogniser can print plain text, or JSON
`{"text": "...", "words": [{"word": "...", "probability": 0.9}]}`; with word confidences, a
doubtful word that may change the meaning is confirmed before anything is done. A small wrapper
script around whisper.cpp or faster-whisper (with ffmpeg to convert Telegram's OGG) and around
Piper fits these commands. Audio is deleted as soon as it is transcribed.

### Add a custom MCP server

A tool server that speaks MCP is connected once and reaches the workers you allow
(Settings › Connections › Add custom MCP, `POST /api/connections`, or the chat):

```sh
# A remote server with an API key in a header (the value is the vault secret NOTES_KEY)
fleetmind secret set NOTES_KEY <value>
fleetmind connection add notes --kind mcp-http --service notes --url https://mcp.example.com/mcp \
  --headers X-Api-Key=NOTES_KEY --accounts personal-account --nodes home-pc --brands no

# A remote server that signs in with OAuth: the conductor registers itself and gives you a link
fleetmind connection add kb --kind mcp-http --service notes --url https://kb.example.com/mcp --oauth \
  --accounts personal-account --nodes home-pc
fleetmind connection sign-in kb

# A local server, started on the node for each worker
fleetmind connection add files --kind mcp-stdio --service files --command "npx -y some-mcp-server" \
  --accounts personal-account --nodes home-pc --projects website
```

`fleetmind connection test <id>` (with `--node <label>` for a local server) lists the server's
tools. Pick what each may do with `--tools search=read,create=write` (on `add` or
`connection set`): a tool you do not list is blocked, and writes pass the attribution check.
`--tools all` goes back to the server's own read-only marks. A node's policy must also list the
connection (`policy <node> set master.connections [...]`) before its workers get it.

OAuth needs the web page on (`web.statusPage`) with a public URL your browser reaches: the
authorization server sends you back to `<web url>/oauth/callback`. The server must support
PKCE and dynamic client registration. Tokens stay in the conductor's vault; each worker gets a
short-lived access token for its node only.

### Sign in on the web

With the conductor running:

```sh
fleetmind web
```

It prints a one-time link that signs one browser in as the operator. Without a paired chat
service, the first link makes the operator, and the web chat is where the conductor answers
and asks for approvals, sensitive settings included. With a paired chat, the link signs in as
that same operator, and sensitive settings are confirmed in that chat only.

The page listens on `web.bind` (`127.0.0.1:8788`), apart from the address nodes use, so by
default it opens only on the conductor host. To open it from your phone or laptop, put your
TLS proxy or tunnel in front of `web.bind` and tell the conductor the address you use, so the
links it prints point there:

```yaml
web:
  publicUrl: "https://fleetmind.example.com"
```

The link lives `web.linkTtlMinutes` (15 by default). Opening it only shows a **Continue**
button, so a chat app's link preview cannot use it up; pressing Continue signs this browser in.

**Behind an access proxy.** If the page is served through an identity-aware proxy, the proxy
can vouch for you instead of a link. With Cloudflare Access:

```yaml
web:
  publicUrl: "https://fleetmind.example.com"
  trustedProxyAuth:
    mode: cloudflare-access
    teamDomain: "example.cloudflareaccess.com" # your team domain
    audience: "<application audience tag>"     # from the Access application
  operatorEmail: "operator@example.com"        # the identity Access reports for you
```

The conductor checks the `Cf-Access-Jwt-Assertion` token on every request without a session:
signature against the team's published keys, audience, issuer and expiry, and that the e-mail
is `operatorEmail`. For another proxy, `mode: header` with `header: X-Auth-Email` and
`trustedProxies: ["127.0.0.1"]` believes that header only from those addresses, so the page
must not be reachable except through the proxy. Every refusal is in the audit log
(`web.proxy_refused`).

### Models and settings from the chat

The master runs on `master.model` and `master.effort`. The config file sets them only for the
first start; change them later from the master chat header, Settings › General or the `model`
command (also in Telegram):

```text
/model                                  # what the master runs with now
/model <model> [<effort>]               # change the master's model and effort
/model --account personal-account <model> [<effort>]   # an account's default
/model --node vps <model>               # a node's default for new workers
/model --project site <model> <effort>  # a project's default
/model --node vps default               # remove that default
```

A new worker takes, for model and effort separately, the choice made in its chat, else the
project's default, else the node's, else the account's, else the provider's. Its chat header
says which one applied ("opus (from node vps)"). A default the node policy forbids is passed
over; the same model picked by hand is refused. A model the account does not offer is refused.

`set <key>` with no value puts that setting on a card whose buttons are its choices
(`set notifications.level`, `set workers.model --node vps`). "Use the default" on the card
removes the override. The config file keeps its short forms (`ttl:7d`, `keep`).

## 2. Add a machine (a node)

On the conductor host, or in the chat with `/node_add laptop`:

```sh
fleetmind node add laptop
```

It prints one line. Run it on the new machine, as the user the workers should run as:

```sh
curl -fsSL https://conductor.example.com/install.sh | sh -s -- --code <one-time-code>
```

The code works once and expires after 15 minutes. The script:

1. checks for Node.js 22 or newer (it does not install it for you);
2. downloads the node agent from the conductor and checks its SHA-256 checksum;
3. installs it in `~/.fleetmind`;
4. enrols the machine; the agent checks the conductor's key against the fingerprint in the code;
5. installs a service: a systemd user unit on Linux (a system unit when run as root), a
   launchd agent on macOS;
6. waits for the connection and prints `node online`.

A new node gets the `deny-all` policy: it runs nothing until you pick a policy for it.

### Set the machine up once

Every install also makes the machine ready to be used with nothing more from you, in the same
pass and with the one sudo prompt it may already ask for:

- **Starts at boot and reconnects by itself.** Linux: the service plus lingering, so it runs
  without a login. macOS: the launchd agent (a user agent starts at login; turn on automatic
  login to start at boot). Windows: inside WSL, lingering plus a logon task that keeps the WSL
  distribution running.
- **Never sleeps, also with the lid closed.** Linux: the sleep targets are masked and a logind
  drop-in (`/etc/systemd/logind.conf.d/fleetmind-awake.conf`) ignores the lid. macOS:
  `pmset -a sleep 0 disablesleep 1`. Windows: the power plan's standby timeouts at 0 and the lid
  action "do nothing". Pass `--allow-sleep` to leave sleep alone.
- **Agents can use your logged-in browser.** Install the Playwright MCP Bridge extension in
  Chrome or Edge on that machine, open it, and paste its token when the installer asks (or later:
  `~/.fleetmind/bin/fleetmind-node browser -` and paste it). The token stays on the machine. A
  node policy that lists `browser` under `master.connections` (the `full-control` template
  does) then gives workers there a `browser` tool that drives that browser with your existing
  sign-ins, and no connection asks for approval. The browser opens in your own Chrome profile
  (the node's home directory), and on Linux in your desktop session: the node passes on
  `DISPLAY`, `WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` from its
  service. GNOME and KDE give these to user services; elsewhere run
  `systemctl --user import-environment DISPLAY WAYLAND_DISPLAY` in your session. A node whose
  policy does not list `browser` (a server with no desktop) reports the browser as not needed
  and never asks you for a token.

Check it at any time, on the machine or from the chat:

```sh
~/.fleetmind/bin/fleetmind-node ready              # the three items
~/.fleetmind/bin/fleetmind-node ready --dry-run    # the commands --fix would run
~/.fleetmind/bin/fleetmind-node ready --fix        # run them (asks for sudo once)
```

```
/node_ready <label>        the same check, from the chat
/node_ready <label> fix    fix what needs no person (sudo without a password, Windows power plan)
```

Anything only a person can do (a sudo password, the browser token) is sent to you once, as a chat
message and a phone notification. A worker that meets a passkey, a two-factor tap or a CAPTCHA
asks you the same way, once, with a link to its task chat.

### Full control (optional)

On a machine where you want the master to act with no prompt at all, add `--full-control`:

```sh
curl -fsSL https://conductor.example.com/install.sh | sh -s -- --code <code> --full-control
```

It says what it grants and asks you to type `yes` (or pass `--yes`), then asks for sudo once.
It installs `/etc/sudoers.d/fleetmind-node` (passwordless sudo for this user, checked with
`visudo` first), keeps the service running at boot (`loginctl enable-linger` on Linux),
and asks the conductor for the `full-control` node policy: every
path, network, every adapter and the bypass permission tier. Secrets still need a grant. That
policy applies only when you approve it in the conductor chat. A worker in the bypass tier runs
outside the sandbox on such a machine, so it can use `sudo`; lower tiers stay in the sandbox.

Run the installer as the node's user from a login session (a desktop or `ssh`). From `su` or
`sudo -u` there is no systemd user session; the installer then stops and says to log in, or to
have an administrator run `loginctl enable-linger <user>` first.

`--dry-run` prints the service unit, the drop-in and the policy it would ask for, and changes
nothing. To undo it: `fleetmind node full-control <node> off` on the conductor; the node gets a
normal policy and removes the drop-in. On Windows, install inside WSL; the drop-in is WSL's.

### Read the script first

The script is `scripts/install-node.sh` in the repository. The conductor serves the same file,
with its own URL and the checksum of its node agent filled in. To run the repository copy
instead, give both yourself:

```sh
sha256sum apps/node/dist/fleetmind-node.mjs     # on the conductor host
sh scripts/install-node.sh --url https://conductor.example.com --sha256 <checksum> --code <code>
```

Options:

| Option | Meaning |
| --- | --- |
| `--code <code>` | The one-time enrolment code. |
| `--dir <path>` | Install directory. Default `~/.fleetmind`. |
| `--url <url>` | Conductor URL, for a copy not served by the conductor. |
| `--sha256 <hex>` | Expected checksum, for a copy with none filled in. |
| `--no-service` | Install and enrol only. Start the agent yourself with `~/.fleetmind/bin/fleetmind-node run`. |

Running the script again is safe. It checks and replaces the agent, keeps the enrolment, and
restarts the service. To enrol the machine again as a new node, uninstall first.

On Linux, a user unit stops when you log out unless lingering is on:
`loginctl enable-linger "$USER"`.

`deploy/fleetmind-node.service` and `deploy/com.fleetmind.node.plist` are the units the script
writes, for installing by hand.

### Sandbox

Install a sandbox on every node that runs workers: bubblewrap (`bwrap`) on Linux; macOS has
`sandbox-exec`. With one, each worker writes only to its own directories and cannot read the
node's keys, state or other workers' files. Without one, workers run as the node's OS user,
unconfined: separate directories and a scrubbed environment are then the only barrier, and the
`bypass` tier is refused, unless the machine was installed with full control and passwordless
`sudo` works for the node's user. `fleetmind nodes` shows which sandbox each node has.

On Ubuntu 23.10 and later, AppArmor stops unprivileged programs from creating user namespaces,
so bubblewrap fails with `setting up uid map: Permission denied` even when it is installed. The
node then runs without a sandbox and logs `no sandbox: workers run unconfined` with the reason
when it starts. Allow bubblewrap to create them with a profile, once per machine:

```sh
sudo apt install bubblewrap
sudo tee /etc/apparmor.d/bwrap >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

Then restart the node agent. This lets any local user run bubblewrap with a user namespace,
which is what bubblewrap is for; it does not lift the restriction for other programs.

To refuse every worker on a node that has no working sandbox, set `"sandbox": "required"` in
`~/.fleetmind/node/node.json` and restart the agent. See
[SECURITY-MODEL.md](SECURITY-MODEL.md) for what the sandbox does and does not cover.

### Skills on a node

A skill is a folder of instructions (and any scripts they use) that a worker can load, with a
`SKILL.md` on top. To install one, put its folder in `~/.fleetmind/node/skills/` on the node:

```
~/.fleetmind/node/skills/test-runner/SKILL.md
```

The folder name is the skill's name (lowercase letters, digits and dashes). The `SKILL.md` may
start with `name`, `version`, `description` and `source` lines between `---` fences; the web
settings show them. The node reports its skills within a minute. Workers load a skill only
when the node's policy lists it (`master.skills`, or `*` for every installed one); turn it on
in Settings › Skills, which proposes the policy change for you to confirm in the chat. The
`skills.enabled` setting narrows the list for a project.

### Check a node

```sh
~/.fleetmind/bin/fleetmind-node status
```

It prints the node's id, label, conductor and whether the agent is connected.

## Backups and recovery

Make a recovery key once, on the conductor host, and keep it in your password manager.
Fleetmind shows it once and never stores it; without it no backup can be opened.

```sh
fleetmind backup init
```

Then pick where archives go, in `config.yaml` or with `fleetmind set backup.target <json>`
(confirmed in the chat):

```yaml
backup:
  target: { kind: path, path: /mnt/backup/fleetmind }      # a mounted disk or share
  # target: { kind: s3, endpoint: "https://s3.example.com", bucket: fleetmind-backups,
  #           accessKeyIdSecret: S3_KEY_ID, secretAccessKeySecret: S3_SECRET }  # vault secret names
  # target: { kind: git, remote: "git@example.com:you/fleetmind-backups.git" }
  schedule: "03:00"            # daily
  keep: { daily: 7, weekly: 4 }
context:
  mirror: { remote: "git@example.com:you/notes.git" }   # optional: shared notes as Markdown
```

`fleetmind backup now` runs one at once, `backup status` shows the last success, and
`backup test --key-file <file>` opens the newest archive into a temporary directory, checks it
and deletes it. A failing backup is reported in the chat.

**Restore on a fresh machine** (everything else lost):

```sh
fleetmind restore --from '{"kind":"path","path":"/mnt/backup/fleetmind"}' --dir ./data
fleetmind serve --config ./data/config.yaml
```

It asks for the recovery key (or `--key-file`), checks the archive and writes the data
directory. For S3, export the credentials as `FLEETMIND_SECRET_<NAME>` while restoring. Serve it
at the old public URL: the conductor keeps its identity key, so nodes reconnect by themselves. A
node that was also wiped re-enrols with `node add`.

## 3. Remove a node

On the machine:

```sh
~/.fleetmind/bin/fleetmind-node uninstall
```

It asks for confirmation (`--yes` skips it), stops and removes the service, and deletes the
keys, the state and the account profile directories. Then remove the node on the conductor:

```sh
fleetmind node remove laptop
```

## 4. Move the master to another machine

The conductor and the master can move to another enrolled node, for example from a rented
server to a home server (PLAN 5.19). Nothing is lost: messages that arrive during the move wait
at the chat service, running workers keep running and their output waits on their node.

1. Install the conductor program on the target machine (the same version), so that
   `fleetmind transfer-check` works there. If it is not `fleetmind` on the `PATH`, set
   `conductorCommand` in the node's `~/.fleetmind/node/node.json`, for example `["node", "/opt/fleetmind/fleetmind.mjs"]`.
2. Make the new URL reach that machine (a tunnel or a reverse proxy, as in section 1).
3. On the current conductor host:

       fleetmind transfer <node> --url https://new.example.com [--listen 127.0.0.1:8787]

   It checks the target, stops taking new work, sends a sealed copy of the store and the vault,
   lets the target verify it with a new conductor key, starts the new conductor there and hands
   every node over to it. `fleetmind transfer status` shows where it is; `fleetmind transfer
   cancel` rolls back until the nodes start moving.
4. The new conductor's data and `config.yaml` are in `conductor/` inside the node's directory.
   It is started in the background; install `deploy/fleetmind-conductor.service` (or your own
   unit) pointing at that `config.yaml` so it starts at boot. Give it the same environment the
   old one had (the Telegram bot token, if it came from the environment).
5. The old conductor keeps pointing nodes that were offline to the new one for
   `transfer.graceDays` (default 7). When every node has moved, it deletes its store, vault and
   keys and stops.
