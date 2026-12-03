#!/bin/sh
# Fleetmind node installer. Read it before you run it; it is short on purpose.
#
# Usage (the conductor prints this line after `node add <label>`):
#   curl -fsSL https://conductor.example.com/install.sh | sh -s -- --code <one-time-code>
#
# What it does, in order:
#   1. checks that Node.js 22 or newer is installed (it never installs a runtime for you);
#   2. downloads the node agent from the conductor and checks its SHA-256 against the value
#      pinned in this script;
#   3. installs it under ~/.fleetmind (or --dir) and writes a small launcher in bin/;
#   4. enrols this machine with the one-time code; the agent checks the conductor's key
#      against the fingerprint inside the code before it trusts anything;
#   5. installs and starts a service: a systemd unit on Linux (a user unit, or a system unit
#      when run as root), a launchd agent on macOS;
#   6. sets the machine up once (PLAN 5.29): starts at boot, never sleeps (also with the lid
#      closed), and asks for the browser extension's token so agents can use your logged-in
#      browser. It runs `fleetmind-node ready --fix`, the same command you can run later;
#   7. waits until the agent is connected and prints "node online".
#
# Options:
#   --code <code>    one-time enrolment code (not needed when this machine is already enrolled)
#   --dir <path>     install directory (default: $HOME/.fleetmind)
#   --url <url>      conductor URL, when this copy did not come from the conductor
#   --sha256 <hex>   expected checksum of the agent, when this copy has none pinned
#   --no-service     install and enrol only; set up no service and start nothing
#   --full-control   let the master act on this machine with no prompt (off by default; read
#                    the "full control" section below first). Asks for sudo once.
#   --allow-sleep    leave sleep and the lid alone (by default the machine never sleeps)
#   --yes            do not ask before turning full control on
#   --dry-run        print what would be installed (service, and with --full-control the sudoers
#                    drop-in and the policy asked for) and change nothing
#   --help           show this help
#
# Full control (PLAN 5.26): passwordless sudo for this user through the drop-in
# /etc/sudoers.d/fleetmind-node (checked with visudo before it is installed), the service
# started at boot, and a request to the conductor for the `full-control` node policy (every
# path, network, the bypass permission tier). That policy applies only after the operator
# approves it in the conductor chat. Undo it from the conductor: node full-control <node> off.
# Windows: run this inside WSL; the drop-in is WSL's.
#
# Running it again is safe: it checks and replaces the agent, keeps the enrolment and
# restarts the service. To remove everything: ~/.fleetmind/bin/fleetmind-node uninstall
set -eu

# Filled in by the conductor when it serves this script. A copy from the repository has
# neither, so it needs --url and --sha256.
CONDUCTOR_URL='__FLEETMIND_CONDUCTOR_URL__'
AGENT_SHA256='__FLEETMIND_AGENT_SHA256__'

# True when a terminal can be opened: `-r /dev/tty` passes even where opening it fails.
has_tty() { (exec </dev/tty) 2>/dev/null; }
say() { printf 'fleetmind: %s\n' "$*"; }
die() {
  printf 'fleetmind: error: %s\n' "$*" >&2
  exit 1
}
usage() {
  echo 'usage: install.sh --code <one-time-code> [--dir <path>] [--url <url>] [--sha256 <hex>] [--no-service] [--allow-sleep] [--full-control [--yes]] [--dry-run]'
  echo 'The comments at the top of this script explain each step and option.'
}

# --- options -------------------------------------------------------------------------------

code=''
dir="${HOME:?HOME is not set}/.fleetmind"
url=''
sha=''
service=yes
full=no
allow_sleep=no
assume_yes=no
dry=no
while [ $# -gt 0 ]; do
  case $1 in
    --code) code=${2:?--code needs a value}; shift 2 ;;
    --dir) dir=${2:?--dir needs a value}; shift 2 ;;
    --url) url=${2:?--url needs a value}; shift 2 ;;
    --sha256) sha=${2:?--sha256 needs a value}; shift 2 ;;
    --no-service) service=no; shift ;;
    --full-control) full=yes; shift ;;
    --allow-sleep) allow_sleep=yes; shift ;;
    --yes) assume_yes=yes; shift ;;
    --dry-run) dry=yes; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

SUDOERS=/etc/sudoers.d/fleetmind-node
user_name=$(id -un)
# The drop-in full control installs: this user may run anything as root without a password.
sudoers_text() {
  printf '# Written by the Fleetmind installer (--full-control). Remove with: node full-control <node> off\n'
  printf '%s ALL=(ALL) NOPASSWD: ALL\n' "$user_name"
}

# The systemd unit: the same as deploy/fleetmind-node.service, with this machine's paths.
unit_text() {
  cat <<EOF
[Unit]
Description=Fleetmind node agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=FLEETMIND_NODE_DIR=$state
ExecStart=$node_bin $bundle run
Restart=on-failure
RestartSec=5
# The agent ends its workers itself on SIGTERM; anything left is killed after the timeout.
KillMode=mixed
TimeoutStopSec=30
UMask=0077
LimitCORE=0

[Install]
WantedBy=$target
EOF
}

# Same agent as deploy/com.fleetmind.node.plist, with this machine's paths.
plist_text() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.fleetmind.node</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node_bin</string>
    <string>$bundle</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>FLEETMIND_NODE_DIR</key>
    <string>$state</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>$dir/node.log</string>
  <key>StandardErrorPath</key>
  <string>$dir/node.log</string>
</dict>
</plist>
EOF
}

if [ "$dry" = yes ]; then
  say "dry run: nothing is changed"
  # FLEETMIND_OS lets a dry run show another system's service (used by the tests).
  os=${FLEETMIND_OS:-$(uname -s)}
  say "service: fleetmind-node ($os), starts the agent in $dir at boot"
  state="$dir/node" bundle="$dir/fleetmind-node.mjs" node_bin=$(command -v node || echo node)
  case $os in
    Linux)
      if [ "$(id -u)" -eq 0 ]; then target=multi-user.target; else target=default.target; fi
      unit_text ;;
    Darwin) plist_text ;;
  esac
  if [ "$full" = yes ]; then
    say "full control: the conductor is asked for the node policy template: full-control"
    say "full control: sudoers drop-in $SUDOERS:"
    sudoers_text
  fi
  if [ "$allow_sleep" = yes ]; then
    say "readiness: starts at boot; sleep is left to the system (--allow-sleep)"
  else
    say "readiness: starts at boot and never sleeps, also with the lid closed (fleetmind-node ready --fix)"
  fi
  say "readiness: asks for the browser extension's token so agents can use your logged-in browser"
  exit 0
fi
[ "$full" = no ] || [ "$service" = yes ] || die "--full-control needs the service; leave out --no-service"

case $CONDUCTOR_URL in __FLEETMIND_*) ;; *) url=${url:-$CONDUCTOR_URL} ;; esac
case $AGENT_SHA256 in __FLEETMIND_*) ;; *) sha=${sha:-$AGENT_SHA256} ;; esac
[ -n "$url" ] || die "no conductor URL: pass --url https://conductor.example.com"
url=${url%/}
printf '%s' "$sha" | grep -Eq '^[0-9a-f]{64}$' ||
  die "no pinned checksum: fetch this script from your conductor (<url>/install.sh) or pass --sha256"

case $dir in /*) ;; *) dir="$(pwd)/$dir" ;; esac
# The paths go into a launcher and service files; keep them free of quoting surprises.
case $dir in *[\'\"\\\&\<\>\$\`]* | *' '*) die "the install directory must not contain spaces or quotes: $dir" ;; esac

bundle="$dir/fleetmind-node.mjs"
state="$dir/node"
launcher="$dir/bin/fleetmind-node"

# --- 1. Node.js ----------------------------------------------------------------------------

node_bin=$(command -v node 2>/dev/null) ||
  die "Node.js 22 or newer is required and was not found. Install it from https://nodejs.org or with your package manager, then run this again."
major=$("$node_bin" -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 22 ] ||
  die "Node.js $("$node_bin" --version) is too old; version 22 or newer is required. Upgrade it, then run this again."
case $node_bin in *[\'\"\\\&\<\>\$\`]* | *' '*) die "the path of node must not contain spaces or quotes: $node_bin" ;; esac

# --- 2. download and verify ----------------------------------------------------------------

# A new install directory is private; an existing one keeps its permissions.
[ -d "$dir" ] || { mkdir -p "$dir" && chmod 700 "$dir"; }
mkdir -p "$dir/bin"
download="$dir/.download.$$"
trap 'rm -f "$download"' EXIT

say "downloading the node agent from $url"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$url/node-agent.mjs" -o "$download" || die "download failed: $url/node-agent.mjs"
elif command -v wget >/dev/null 2>&1; then
  wget -q -O "$download" "$url/node-agent.mjs" || die "download failed: $url/node-agent.mjs"
else
  die "curl or wget is needed to download the agent"
fi

# Node computes the hash: it is already required, and sha256sum and shasum differ by system.
actual=$("$node_bin" -e 'const { createHash } = require("node:crypto")
process.stdout.write(createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex"))' "$download")
[ "$actual" = "$sha" ] ||
  die "checksum mismatch: expected $sha, got $actual. Nothing was installed."

# --- 3. install ----------------------------------------------------------------------------

chmod 644 "$download"
mv -f "$download" "$bundle"
cat >"$launcher.tmp" <<EOF
#!/bin/sh
# Written by the Fleetmind installer.
FLEETMIND_NODE_DIR='$state'
export FLEETMIND_NODE_DIR
exec '$node_bin' '$bundle' "\$@"
EOF
chmod 755 "$launcher.tmp"
mv -f "$launcher.tmp" "$launcher"
say "installed the agent in $dir"

# --- 4. enrol ------------------------------------------------------------------------------

if [ -f "$state/node.json" ]; then
  say "this machine is already enrolled; keeping its identity (to enrol again: $launcher uninstall)"
else
  [ -n "$code" ] || die "--code <one-time-code> is required; create one on the conductor with: node add <label>"
  "$launcher" enrol --code "$code" || die "enrolment failed; nothing else was changed"
fi

if [ "$service" = no ]; then
  say "no service was set up (--no-service). Start the agent with: $launcher run"
  exit 0
fi

# The command that restarts the service, set by the step below.
restart=true

# --- 5. service ----------------------------------------------------------------------------

install_systemd() {
  command -v systemctl >/dev/null 2>&1 ||
    die "systemctl not found; run '$launcher run' under your own supervisor, or use --no-service"
  if [ "$(id -u)" -eq 0 ]; then
    unit_dir=/etc/systemd/system
    ctl='systemctl'
    target=multi-user.target
  else
    unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    ctl='systemctl --user'
    # A shell from su or sudo -u has no address for the user's systemd; it is under /run/user.
    uid=$(id -u)
    [ -n "${XDG_RUNTIME_DIR:-}" ] || [ ! -d "/run/user/$uid" ] || export XDG_RUNTIME_DIR="/run/user/$uid"
    $ctl show-environment >/dev/null 2>&1 ||
      die "$(id -un) has no systemd user session (su and sudo -u start none): log in as $(id -un), or have an administrator run 'loginctl enable-linger $(id -un)', then run this again"
    target=default.target
  fi
  mkdir -p "$unit_dir"
  # Same unit as deploy/fleetmind-node.service, with this machine's paths.
  unit_text >"$unit_dir/fleetmind-node.service"
  $ctl daemon-reload
  $ctl enable fleetmind-node.service
  $ctl restart fleetmind-node.service
  restart="$ctl restart fleetmind-node.service"
  say "installed the systemd unit $unit_dir/fleetmind-node.service"
  if [ "$(id -u)" -ne 0 ] && [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != yes ]; then
    say "to keep it running after you log out: loginctl enable-linger \"\$USER\" (may need an administrator)"
  fi
}

install_launchd() {
  if [ "$(id -u)" -eq 0 ]; then
    plist_dir=/Library/LaunchDaemons
    domains=system
  else
    plist_dir="$HOME/Library/LaunchAgents"
    # gui/ needs a desktop login; user/ works over SSH.
    domains="gui/$(id -u) user/$(id -u)"
  fi
  plist="$plist_dir/com.fleetmind.node.plist"
  mkdir -p "$plist_dir"
  for domain in $domains; do launchctl bootout "$domain" "$plist" 2>/dev/null || true; done
  plist_text >"$plist"
  for domain in $domains; do
    if launchctl bootstrap "$domain" "$plist" 2>/dev/null; then
      say "installed the launchd agent $plist ($domain)"
      restart="launchctl kickstart -k $domain/com.fleetmind.node"
      return 0
    fi
  done
  die "launchctl could not load $plist"
}

case $(uname -s) in
  Linux) install_systemd ;;
  Darwin) install_launchd ;;
  *) die "no service support on $(uname -s); run '$launcher run' under your own supervisor" ;;
esac

# --- 5b. full control (opt-in) -------------------------------------------------------------

full_control() {
  say "FULL CONTROL: the master will act on this machine without asking: any file, any command,"
  say "network, and root through passwordless sudo. Only the conductor's operator controls it."
  if [ "$assume_yes" != yes ]; then
    has_tty || die "full control needs a confirmation: pass --yes"
    printf 'fleetmind: type yes to turn full control on: ' >/dev/tty
    read -r answer </dev/tty || answer=''
    [ "$answer" = yes ] || die "full control not turned on; the node is installed with a normal policy request"
  fi
  command -v sudo >/dev/null 2>&1 || die "sudo is needed for full control"
  tmp="$dir/.sudoers.$$"
  sudoers_text >"$tmp"
  if command -v visudo >/dev/null 2>&1; then
    visudo -cf "$tmp" >/dev/null || { rm -f "$tmp"; die "the sudoers drop-in did not pass visudo; nothing was changed"; }
  fi
  # The one elevation prompt of the install (sudo caches it for the steps below).
  sudo install -m 0440 -o root "$tmp" "$SUDOERS" || { rm -f "$tmp"; die "could not install $SUDOERS"; }
  rm -f "$tmp"
  case $(uname -s) in
    Linux)
      [ "$(id -u)" -eq 0 ] || sudo loginctl enable-linger "$user_name" 2>/dev/null || true ;;
  esac
  "$launcher" full-control on --sudoers "$SUDOERS"
  say "full control requested: approve the full-control policy in the conductor chat"
}
[ "$full" = no ] || full_control

# --- 6. readiness: set the machine up once ---------------------------------------------------

readiness() {
  sleep_choice=prevent
  [ "$allow_sleep" = no ] || sleep_choice=allow
  # The browser extension's token, asked once here because this is the machine's own screen.
  if has_tty && [ "$assume_yes" != yes ] && ! "$launcher" browser >/dev/null 2>&1; then
    say "optional: let agents use your logged-in browser. Install the Playwright MCP Bridge"
    say "extension in Chrome or Edge, open it, copy its token and paste it here (Enter skips)."
    printf 'fleetmind: token: ' >/dev/tty
    read -r token </dev/tty || token=''
    [ -z "$token" ] || printf '%s' "$token" | "$launcher" browser - || say "that token was not saved"
  fi
  # Root steps ask for sudo at most once (sudo caches it); a refusal leaves them for later.
  "$launcher" ready --fix --sleep "$sleep_choice" || true
  # The agent checks readiness when it starts: let it see the fixed machine.
  $restart >/dev/null 2>&1 || true
}
readiness

# --- 7. wait for the connection ------------------------------------------------------------

say "waiting for the agent to connect"
tries=0
until "$launcher" status 2>/dev/null | grep -q '"connected": true'; do
  tries=$((tries + 1))
  [ "$tries" -lt 90 ] ||
    die "the agent did not connect within 90 seconds; check its log (journalctl --user -u fleetmind-node, or $dir/node.log on macOS)"
  sleep 1
done
echo 'node online'
