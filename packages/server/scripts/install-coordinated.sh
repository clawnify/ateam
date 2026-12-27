#!/usr/bin/env bash
# Install the `ateam` server on a Linux box, straight from a GitHub Release:
#
#   curl -fsSL https://raw.githubusercontent.com/clawnify/ateam/main/packages/server/scripts/install.sh | bash
#
# Run it AS THE USER that will own the agents (not root) — everything lands under
# that user's home. The optional browser/tailnet setup needs sudo. Re-running upgrades
# the dist in place. Files are only ever created or overwritten, never removed.
#
# Options:
#   --service       also run the engine as a service, so it comes back after logout
#                   and reboot (required for the iOS app, which cannot start a daemon
#                   on demand the way the desktop does over SSH). Under systemd, a
#                   SYSTEM unit where passwordless sudo is available, a `--user` one
#                   otherwise: only the former can stop the kernel from picking the
#                   daemon over the agents it supervises. On a Sprite (no systemd), a
#                   Sprite service, which starts the engine when the Sprite boots.
#                   A re-run on a box that already has either keeps it. With the
#                   system unit it also installs earlyoom (apt), which ends a runaway
#                   process before it freezes the box.
#   --tailscale     also join your tailnet and open the phone's port on it (implies
#                   --service). Installs Tailscale if it's missing and starts it,
#                   then prints a link to approve the box with, unless TS_AUTHKEY is
#                   set. Kernel mode where the box has /dev/net/tun; userspace mode,
#                   with Tailscale Serve forwarding the port, where it hasn't. Needs
#                   passwordless sudo. A re-run without it keeps the port.
#   --browser       install the box's browser before the engine first starts.
#                   Needs amd64 Debian/Ubuntu and passwordless sudo. A failure
#                   is reported separately and does not prevent terminal work.
#
# Env knobs:
#   ATEAM_VERSION   release tag to install (default: the latest release)
#   ATEAM_TARBALL   URL *or* local path to an ateam-server.tar.gz, bypassing the
#                   release lookup (dev/air-gapped installs)
#   ATEAM_WS_ADDR   <tailnet-ip>:<port> for the iOS app's WebSocket listener. Kept in
#                   ~/.ateam/ws-addr, which every engine on the box reads however it
#                   was started, and in the systemd unit by --service. On a re-run
#                   without it, the address the box already uses is kept.
#   ATEAM_WS_ADDR_DEFAULT  an address used only when neither ATEAM_WS_ADDR nor the
#                   box already has one. The desktop passes the box's tailnet IP this
#                   way, so an upgrade never replaces an address that works.
#   TS_AUTHKEY      a Tailscale auth key for --tailscale, to join without a browser.
#                   A tagged key keeps the box on the tailnet: tagged devices don't
#                   expire, while one approved from a link drops off after 180 days.
#   ATEAM_PAIR_DEVICE  the sha256 (hex) of a token a device made for itself: pairs that
#                   device before the engine first starts (`ateam pair --add-device`).
#                   Ateam Go's Create a box sets it, so the box knows the phone that
#                   made it. ATEAM_PAIR_LABEL names the device (default "Phone").
#
# Node: the dist externalizes two native modules — better-sqlite3 and the
# prebuilt node-pty fork — so the box needs a Node whose ABI both ship binaries
# for, and NO compiler. Node 22 is the version this is proven on; if the box has
# nothing suitable, nvm + node 22 are installed into the user's home.
install_main() {
set -euo pipefail
export -n -f install_main

REPO="clawnify/ateam"
APP_DIR="$HOME/ateam-app"
BIN_DIR="$HOME/.local/bin"
WANT_SERVICE=0
WANT_TAILSCALE=0
WANT_BROWSER=0
for arg in "$@"; do
	case "$arg" in
	--service) WANT_SERVICE=1 ;;
	# The phone needs an engine that's already running, which only a service gives it.
	--tailscale) WANT_TAILSCALE=1 WANT_SERVICE=1 ;;
	--browser) WANT_BROWSER=1 ;;
	*)
		printf '\n!! unknown option: %s (the options are --service, --tailscale and --browser)\n' "$arg" >&2
		exit 1
		;;
	esac
done
# The port the phone's WebSocket uses when --tailscale picks the address, the same
# default the desktop offers (WS_DEFAULT_PORT).
WS_PORT=8787
# The engine's data dir, resolved as cli.ts does; the phone's address is kept in it.
DATA_DIR="${ATEAM_DATA_DIR:-$HOME/.ateam}"
WS_ADDR_FILE="$DATA_DIR/ws-addr"
SYS_UNIT=/etc/systemd/system/ateam.service
USER_UNIT="$HOME/.config/systemd/user/ateam.service"
SPRITE_ENV="$(command -v sprite-env 2>/dev/null || true)"
if [ -z "$SPRITE_ENV" ] && [ -x /.sprite/bin/sprite-env ]; then SPRITE_ENV=/.sprite/bin/sprite-env; fi
# What supervises the engine here. systemd only when it actually is the init: a
# Sprite ships a systemctl binary with nothing behind it, so every systemctl call
# there fails. /run/systemd/system is the marker sd_booted() checks.
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null; then
	SVC_MGR=systemd
elif [ -n "$SPRITE_ENV" ]; then
	SVC_MGR=sprite
else
	SVC_MGR=none
fi
TMP="$(mktemp -d)"
install_state() { printf '%s\n' "$1" > "$APP_DIR/install-state.tmp"; mv "$APP_DIR/install-state.tmp" "$APP_DIR/install-state"; }
finish_install() {
    rc=$?
    if [ "$rc" = 0 ]; then install_state ready; else install_state "failed:$rc"; fi
    rm -rf "$TMP"
}
trap finish_install EXIT
install_state preparing

step() { printf '\n==> %s\n' "$1"; }
info() { printf '    %s\n' "$1"; }
die() {
	printf '\n!! %s\n' "$1" >&2
	exit 1
}

# The running engine daemon, identified by the one command line it always has:
# APP_DIR is fixed, and the systemd unit execs that same launcher.
DAEMON_PAT='ateam-app/cli\.js daemon'
# The PTY daemon, which owns every live agent session (its children).
PTY_PAT='ateam-app/daemon\.js'
RPC_SOCK="${ATEAM_RPC_SOCK:-$HOME/.ateam/rpc.sock}"
# `|| true` earns its place: pgrep exits 1 when nothing matches, and under
# `pipefail` that becomes the substitution's status, which would trip `set -e` on
# the ordinary "no daemon running" case.
daemon_pid() { pgrep -u "$(id -u)" -f "$DAEMON_PAT" 2>/dev/null | head -1 || true; }

# A one-shot RPC probe. It never starts an engine, retries until the socket is
# listening, and exits immediately after validating the activated release.
handshake() {
    timeout 25 "$NODE" - "$RPC_SOCK" "$APP_DIR/package.json" <<'NODE' || true
const net = require('node:net');
const expected = require(process.argv[3]).version;
function dial() {
    const socket = net.connect(process.argv[2]);
    let input = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify({t:'req', id:1, method:'system:hello', args:[]}) + '\n'));
    socket.on('error', () => { socket.destroy(); setTimeout(dial, 100); });
    socket.on('data', chunk => {
        input += chunk;
        // The reply by its id: an engine still starting can send an event first.
        const lines = input.split('\n');
        input = lines.pop();
        const line = lines.find(l => l.startsWith('{"t":"res","id":1,'));
        if (!line) return;
        try {
            const reply = JSON.parse(line);
            if (!reply.ok || !reply.result?.protocolVersion || reply.result.release !== expected) process.exit(1);
            console.log(JSON.stringify(reply));
            socket.destroy();
            process.exit(0);
        } catch { process.exit(1); }
    });
}
dial();
NODE
}

if [ "$(id -u)" = 0 ]; then die "run this as the user that will own the agents, not as root"; fi
command -v curl >/dev/null || die "curl is required"
command -v tar >/dev/null || die "tar is required"

# ---------------------------------------------------------------- node -------

# Print the major version of a node binary, or nothing if it can't run.
node_major() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true; }

# Echo the best node on the box, preferring an existing v22 (the ABI both native
# modules are proven against) over a newer one.
find_node() {
	local best="" cand major
	for cand in "$HOME"/.nvm/versions/node/v22*/bin/node "$(command -v node || true)" \
		"$HOME"/.nvm/versions/node/v*/bin/node; do
		[ -x "${cand:-}" ] || continue
		major="$(node_major "$cand")"
		[ -n "$major" ] && [ "$major" -ge 22 ] 2>/dev/null || continue
		if [ "$major" = 22 ]; then
			echo "$cand"
			return 0
		fi
		[ -n "$best" ] || best="$cand"
	done
	echo "$best"
}

install_node22() {
	step "installing node 22 (nvm, into \$HOME — no sudo, no system packages)"
	curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash >/dev/null
	# nvm's shell functions are not written for `set -eu`; relax around them only.
	set +eu
	# shellcheck disable=SC1091
	. "$HOME/.nvm/nvm.sh"
	nvm install 22 >/dev/null
	nvm alias default 22 >/dev/null
	set -eu
}

step "[1/7] locate a Node ≥ 22"
NODE="$(find_node)"
if [ -z "$NODE" ]; then
	install_node22
	NODE="$(find_node)"
	[ -n "$NODE" ] || die "node 22 install failed"
fi
info "node: $NODE ($("$NODE" --version))"

# ------------------------------------------------------------- download ------

step "[2/7] fetch the server dist"
TARBALL="$TMP/ateam-server.tar.gz"
if [ -n "${ATEAM_TARBALL:-}" ] && [ -f "$ATEAM_TARBALL" ]; then
	info "source: $ATEAM_TARBALL (local)"
	cp "$ATEAM_TARBALL" "$TARBALL"
else
	if [ -n "${ATEAM_TARBALL:-}" ]; then
		URL="$ATEAM_TARBALL"
	elif [ -n "${ATEAM_VERSION:-}" ]; then
		URL="https://github.com/$REPO/releases/download/$ATEAM_VERSION/ateam-server.tar.gz"
	else
		URL="https://github.com/$REPO/releases/latest/download/ateam-server.tar.gz"
	fi
	info "source: $URL"
	curl -fsSL -o "$TARBALL" "$URL" ||
		die "download failed — no ateam-server.tar.gz on that release. See https://github.com/$REPO/releases"
fi

tar -xzf "$TARBALL" -C "$TMP"
# Only clobber a working install once we know the payload is intact.
for f in cli.js daemon.js package.json; do
	[ -f "$TMP/$f" ] || die "malformed tarball: missing $f"
done
# Refuse an old payload before touching the running install: it cannot honor
# the startup barrier or connect-only verification required by this installer.
"$NODE" -e 'if (require(process.argv[1]).ateamLifecycle !== 1) process.exit(1)' "$TMP/package.json" ||
    die "this server release predates coordinated startup; use a release containing lifecycle version 1"

step "[3/7] prepare the installation"
mkdir -p "$BIN_DIR"
# Prepare the complete payload before stopping the current engine.
# The startup gate below protects activation of these files.

# ------------------------------------------------------------- natives -------

# npm ships with node; use the one beside the node we picked so the modules are
# built/downloaded for that exact ABI.
NPM="$(dirname "$NODE")/npm"
[ -x "$NPM" ] || NPM="$(command -v npm || true)"
[ -n "$NPM" ] || die "npm not found beside $NODE"

natives_load() { (cd "$TMP" && "$NODE" -e 'require("better-sqlite3");require("node-pty")' >/dev/null 2>&1); }

step "[4/7] install native modules (prebuilt — no compiler needed)"
(cd "$TMP" && PATH="$(dirname "$NODE"):$PATH" "$NPM" install --omit=dev --no-audit --no-fund >/dev/null 2>&1) ||
	die "npm install failed in staging directory $TMP"

if ! natives_load; then
	# The known failure: a Node newer than the prebuilds cover (node-pty has no
	# binary for it). Fall back to 22, which both modules ship for.
	info "native modules don't load under $("$NODE" --version) — falling back to node 22"
	install_node22
	NODE="$(find_node)"
	NPM="$(dirname "$NODE")/npm"
	(cd "$TMP" && PATH="$(dirname "$NODE"):$PATH" "$NPM" install --omit=dev --no-audit --no-fund >/dev/null 2>&1)
	natives_load || die "native modules still fail to load under $("$NODE" --version)"
fi
info "better-sqlite3 + node-pty load OK"

# ------------------------------------------------------------ tailscale -----

# Opt-in (`--tailscale`). The phone reaches a box over a WebSocket on your tailnet,
# so this joins one and picks the engine's phone port. Kernel mode where the box
# has a TUN device: the port binds the box's own tailnet address. Userspace mode
# where it has none: no interface carries that address, so the engine listens on
# 127.0.0.1 and Tailscale Serve forwards the tailnet port to it, which the engine
# then reports as its address (reachableWsAddr in tailnet.ts).
TS_WS_DEFAULT=""
TS_IP=""
# tailscaled's state (Running, NeedsLogin, Stopped, …), or nothing while no daemon answers.
ts_state() {
	tailscale status --json 2>/dev/null | sed -n 's/^ *"BackendState": *"\([A-Za-z]*\)".*/\1/p' | head -1 || true
}
if [ "$WANT_TAILSCALE" = 1 ]; then
	step "join your tailnet (--tailscale)"
	sudo -n true 2>/dev/null || die "--tailscale needs passwordless sudo, to install and run Tailscale"
	if ! command -v tailscale >/dev/null; then
		info "installing Tailscale"
		curl -fsSL https://tailscale.com/install.sh | sh >"$TMP/tailscale-install.log" 2>&1 ||
			die "Tailscale's installer failed: $(tail -3 "$TMP/tailscale-install.log")"
	fi
	TSD_FLAGS=""
	if [ ! -c /dev/net/tun ]; then TSD_FLAGS="--tun=userspace-networking"; fi
	if [ -z "$(ts_state)" ]; then
		case "$SVC_MGR" in
		systemd)
			# The package's unit reads its flags from here.
			if [ -n "$TSD_FLAGS" ]; then
				if grep -q '^FLAGS=' /etc/default/tailscaled 2>/dev/null; then
					sudo sed -i "s|^FLAGS=.*|FLAGS=\"$TSD_FLAGS\"|" /etc/default/tailscaled
				else
					echo "FLAGS=\"$TSD_FLAGS\"" | sudo tee -a /etc/default/tailscaled >/dev/null
				fi
			fi
			sudo systemctl enable tailscaled >/dev/null 2>&1 || true
			sudo systemctl restart tailscaled || die "tailscaled didn't start: sudo systemctl status tailscaled"
			;;
		sprite)
			# No systemd on a Sprite: a Sprite service runs it, and starts it on boot.
			# It may exist already with its daemon still starting; the wait below covers that.
			"$SPRITE_ENV" services create tailscaled --cmd sudo --no-stream \
				--args "/usr/sbin/tailscaled,--state=/var/lib/tailscale/tailscaled.state,--socket=/run/tailscale/tailscaled.sock${TSD_FLAGS:+,$TSD_FLAGS}" \
				>/dev/null 2>&1 || true
			;;
		*) die "no systemd (and not a Sprite) on this box: start tailscaled from your own init, then re-run" ;;
		esac
		for _ in $(seq 1 30); do
			if [ -n "$(ts_state)" ]; then break; fi
			sleep 1
		done
		[ -n "$(ts_state)" ] || die "tailscaled didn't come up"
	fi
	# A daemon that just started reports NoState or Starting for a moment, even on a
	# box that is already on a tailnet: wait for it to settle before deciding.
	for _ in $(seq 1 15); do
		case "$(ts_state)" in NoState | Starting) sleep 1 ;; *) break ;; esac
	done
	TS_STATE="$(ts_state)"
	if [ "$TS_STATE" = Running ]; then
		# Already on a tailnet. Let this user run tailscale without sudo, as the engine
		# does to read Serve's forwards.
		sudo tailscale set --operator="$(id -un)" >/dev/null 2>&1 || true
	else
		UP_ARGS=(--operator="$(id -un)" --timeout=15m)
		if [ -n "${TS_AUTHKEY:-}" ]; then
			# From a file, so the key never shows in the process list.
			(
				umask 077
				printf '%s' "$TS_AUTHKEY" >"$TMP/ts-authkey"
			)
			UP_ARGS+=(--auth-key="file:$TMP/ts-authkey")
		elif [ "$TS_STATE" = NeedsLogin ]; then
			info "approve this box on your tailnet: open the link Tailscale prints below, and press Connect there"
		fi
		if ! sudo tailscale up "${UP_ARGS[@]}"; then
			if [ -n "${TS_AUTHKEY:-}" ]; then
				die "Tailscale refused the auth key in TS_AUTHKEY, so this box didn't join your tailnet"
			fi
			die "this box didn't join your tailnet: it wasn't approved on Tailscale within 15 minutes, or Tailscale refused it. Run the phone setup again for a new link"
		fi
	fi
	TS_IP="$(tailscale ip -4 2>/dev/null | head -1 || true)"
	[ -n "$TS_IP" ] || die "the box joined your tailnet but has no IPv4 address there"
	# Whether an interface carries the address. hostname -I where there's no iproute2.
	if { ip -4 -o addr show 2>/dev/null || hostname -I 2>/dev/null; } | grep -wF "$TS_IP" >/dev/null; then
		TS_WS_DEFAULT="$TS_IP:$WS_PORT"
		info "on your tailnet as $TS_IP"
	else
		TS_WS_DEFAULT="127.0.0.1:$WS_PORT"
		info "on your tailnet as $TS_IP (userspace mode: Tailscale Serve forwards the phone's port)"
	fi
fi

# ------------------------------------------------------- phone address ------

# Upgrading IS re-running this script, and a phone user who doesn't re-export
# ATEAM_WS_ADDR must not lose the phone's only way in. An explicit ATEAM_WS_ADDR
# wins; else whatever the box already serves the phone on: a systemd unit of either
# scope (so a user to system upgrade keeps it), the Sprite's service, the address
# file. Only then the caller's ATEAM_WS_ADDR_DEFAULT.
#
# Written to the file BEFORE the old daemon stops, so its replacement
# and any later `ateam attach` spawn serve the phone too. An address kept
# only in a service's environment was lost by every daemon started any other way.
WS_ADDR="${ATEAM_WS_ADDR:-}"
WS_FROM="ATEAM_WS_ADDR"
if [ -z "$WS_ADDR" ]; then
	for u in "$SYS_UNIT" "$USER_UNIT"; do
		[ -f "$u" ] || continue
		WS_ADDR="$(sed -n 's/^Environment=ATEAM_WS_ADDR=//p' "$u" | tail -1)"
		if [ -n "$WS_ADDR" ]; then
			WS_FROM="$u"
			break
		fi
	done
fi
if [ -z "$WS_ADDR" ] && [ "$SVC_MGR" = sprite ]; then
	WS_ADDR="$("$SPRITE_ENV" services get ateam 2>/dev/null | "$NODE" -e '
		let s = "";
		process.stdin.on("data", (d) => (s += d)).on("end", () => {
			try { process.stdout.write(JSON.parse(s).env?.ATEAM_WS_ADDR ?? ""); } catch {}
		});' || true)"
	if [ -n "$WS_ADDR" ]; then WS_FROM="the Sprite's ateam service"; fi
fi
if [ -z "$WS_ADDR" ] && [ -f "$WS_ADDR_FILE" ]; then
	WS_ADDR="$(head -1 "$WS_ADDR_FILE" | tr -d '[:space:]')"
	if [ -n "$WS_ADDR" ]; then WS_FROM="$WS_ADDR_FILE"; fi
fi
if [ -z "$WS_ADDR" ] && [ -n "$TS_WS_DEFAULT" ]; then
	WS_ADDR="$TS_WS_DEFAULT"
	WS_FROM="--tailscale"
fi
if [ -z "$WS_ADDR" ] && [ -n "${ATEAM_WS_ADDR_DEFAULT:-}" ]; then
	WS_ADDR="$ATEAM_WS_ADDR_DEFAULT"
	WS_FROM="ATEAM_WS_ADDR_DEFAULT"
fi
# --tailscale asks for the box's tailnet address, so an old one goes: a box that joined
# again as a new node has a new IP (seen on a test box that logged out and back in), and
# an engine bound to the old one serves no one. An address set with ATEAM_WS_ADDR, or one
# off the tailnet (100.64.0.0/10), stays as it is.
if [ "$WANT_TAILSCALE" = 1 ] && [ -n "$TS_WS_DEFAULT" ] && [ -n "$WS_ADDR" ] &&
	[ "$WS_FROM" != ATEAM_WS_ADDR ]; then
	OLD_HOST="${WS_ADDR%:*}"
	OCTET2="$(printf '%s' "$OLD_HOST" | cut -d. -f2)"
	case "$OLD_HOST" in
	100.*.*.*)
		if [ "$OLD_HOST" != "$TS_IP" ] && [ "$OCTET2" -ge 64 ] 2>/dev/null && [ "$OCTET2" -le 127 ]; then
			WS_ADDR="$TS_WS_DEFAULT"
			WS_FROM="--tailscale, in place of $OLD_HOST, an address this box no longer has"
		fi
		;;
	esac
fi
if [ -n "$WS_ADDR" ]; then
	mkdir -p "$DATA_DIR"
	printf '%s\n' "$WS_ADDR" >"$WS_ADDR_FILE"
	info "phone listener: $WS_ADDR (from $WS_FROM), kept in $WS_ADDR_FILE"
fi
# An engine on loopback is reached from the tailnet only through Serve. Serve keeps
# the forward in tailscaled's state, so a later re-run without --tailscale keeps it.
case "$WS_ADDR" in
127.0.0.1:* | localhost:*)
	if [ "$WANT_TAILSCALE" = 1 ]; then
		sudo tailscale serve --bg --tcp "${WS_ADDR##*:}" "tcp://localhost:${WS_ADDR##*:}" >/dev/null ||
			die "Tailscale Serve didn't take the phone's port: sudo tailscale serve status"
		info "Tailscale Serve forwards $TS_IP:${WS_ADDR##*:} to the engine"
	fi
	;;
esac

# ------------------------------------------------------ Sprite service ------

# On a Sprite the service must own the engine and must never be restarted.
# Measured on a Sprite: sprite-env restarts a service whose process exits (at once
# after exit 0, with backoff otherwise), and stopping, restarting or deleting a
# service, or restarting it after an exit, kills every process it started, setsid
# or not. The PTY daemon holding every live agent is one of those. So the service
# runs a keeper loop that never exits: when the engine stops (this upgrade, or a
# crash) the loop starts it again from the installed dist, and the PTY daemon is
# untouched. A quick exit means another engine owns the socket, so it waits longer.
# An older service that execs the engine directly is moved to the loop, but only
# while no agent runs, since moving it means deleting it. No commas: sprite-env
# splits --args on them.
KEEPER=': ateam-keeper; while :; do s=$SECONDS; ateam daemon --supervised; if [ $((SECONDS - s)) -lt 10 ]; then sleep 30; else sleep 1; fi; done'
SPRITE_PLAN=""
# "<exists> <is the keeper> <pid sprite-env has for it, or ->", each 0/1.
sprite_service() {
	"$SPRITE_ENV" services get ateam 2>/dev/null | "$NODE" -e '
		let s = "";
		process.stdin.on("data", (d) => (s += d)).on("end", () => {
			try {
				const j = JSON.parse(s);
				const keeper = (j.args || []).join(" ").includes("ateam-keeper");
				process.stdout.write(`1 ${keeper ? 1 : 0} ${j.state?.pid ?? "-"}`);
			} catch {
				process.stdout.write("0 0 -");
			}
		});' || echo "0 0 -"
}
if [ "$SVC_MGR" = sprite ]; then
	read -r SVC_EXISTS SVC_KEEPER SVC_PID <<<"$(sprite_service)"
	if [ "$WANT_SERVICE" = 0 ] && [ "$SVC_EXISTS" = 1 ]; then WANT_SERVICE=1; fi
	# A live agent is a child of a PTY daemon; check every one there is.
	SESSIONS=""
	for p in $(pgrep -f "$PTY_PAT" 2>/dev/null || true); do
		if [ -n "$(pgrep -P "$p" 2>/dev/null | head -1 || true)" ]; then SESSIONS=1; fi
	done
	if [ "$SVC_EXISTS" = 1 ] && [ "$SVC_KEEPER" = 1 ]; then
		SPRITE_PLAN=keeper
	elif [ "$SVC_EXISTS" = 1 ] && [ -z "$SESSIONS" ]; then
		SPRITE_PLAN=migrate
	elif [ "$SVC_EXISTS" = 1 ] && [ "$SVC_PID" != - ] && kill -0 "$SVC_PID" 2>/dev/null; then
		die "agents are running under this Sprite's ateam service, and restarting its engine would end them. Re-run this installer when no agent is running."
	elif [ "$SVC_EXISTS" = 1 ]; then
		# sprite-env lost track of the service's process (its pid is gone), so stopping
		# the engine below triggers no restart and the agents keep running.
		SPRITE_PLAN=outside
	elif [ "$WANT_SERVICE" = 1 ]; then
		SPRITE_PLAN=create
	fi
fi

# ------------------------------------------------------------- restart ------

# Serialize only activation with daemon initialization. Existing sessions hold
# no startup gate. The outer install lock still covers staging through verification.
exec 9>"$APP_DIR/startup.lock"
flock -x 9
install_state activating
# Publish the guarded CLI atomically BEFORE stopping legacy processes. An older
# attach already in flight spawns its absolute cli.js path, bypassing the launcher;
# that path must now load the guarded version, not resurrect the legacy engine
# between our stop and activation. Native modules are staged and activated below.
mkdir -p "$APP_DIR"
cp "$TMP/cli.js" "$APP_DIR/.cli-next.js"
mv "$APP_DIR/.cli-next.js" "$APP_DIR/cli.js"
# Publish supervisor ownership before stopping the old daemon. Reconnecting
# clients must never fill this gap with an out-of-service engine.
if [ "$SVC_MGR" = sprite ] && { [ "$SPRITE_PLAN" = keeper ] || [ "$SPRITE_PLAN" = create ] || [ "$SPRITE_PLAN" = migrate ]; }; then
    printf 'sprite\n' > "$APP_DIR/service-owner"
elif [ "$SVC_MGR" = systemd ] && { [ "$WANT_SERVICE" = 1 ] || [ -f "$SYS_UNIT" ] || [ -f "$USER_UNIT" ]; }; then
    WANT_SERVICE=1
    if sudo -n true 2>/dev/null; then OWNER=system; else OWNER=user; fi
    printf '%s\n' "$OWNER" > "$APP_DIR/service-owner"
fi

step "[5/7] stop the daemon still running the old dist"
# An upgrade that does not restart is not an upgrade. A running daemon holds its
# code in MEMORY, so overwriting cli.js above changes nothing about what it
# serves: the box keeps answering `system:hello` with the PREVIOUS protocol
# version, and every client goes on refusing it ("update the older side") however
# many times this installer is re-run, with the new dist sitting on disk beside it.
#
# Live agents are untouched. They belong to the PTY daemon (pty/daemon.ts), a
# separate detached process this never signals; the engine reattaches to it on
# start, and it only idle-exits once it has neither sessions nor clients. Clients
# see a blip and no more: the desktop reconnects over SSH, the phone reattaches.
#
# Stop the old engine while the startup gate excludes replacements. The chosen
# supervisor starts the new payload after activation; verification is connect-only.
# A Sprite's keeper itself is deliberately left alone.
OLD_PID="$(daemon_pid)"
# Every daemon running now. Waited on by pid, not by DAEMON_PAT: systemd can start
# a new engine 2s after the kill (see below), and that one must not read as the
# old daemon refusing to stop. It parks at the startup gate held above.
OLD_PIDS="$(pgrep -u "$(id -u)" -f "$DAEMON_PAT" 2>/dev/null || true)"
# Still matching the pattern, so a zombie (its cmdline is empty) or a reused pid
# does not count as alive.
old_alive() {
	local now
	now="$(pgrep -u "$(id -u)" -f "$DAEMON_PAT" 2>/dev/null || true)"
	for p in $OLD_PIDS; do
		if printf '%s\n' "$now" | grep -qx "$p"; then return 0; fi
	done
	return 1
}
if [ -n "$OLD_PID" ]; then
	pkill -u "$(id -u)" -f "$DAEMON_PAT" 2>/dev/null || true
    for _ in $(seq 1 100); do
        old_alive || break
        sleep 0.1
    done
    ! old_alive || die "old daemon did not stop; installation was not activated"
	info "stopped the old daemon (pid $OLD_PID); its agents keep running"
	# Under systemd a unit this installer wrote restarts it 2s later
	# (RestartForceExitStatus, see the service step); that engine waits at the
	# startup gate held above, so it never runs a half-copied payload. A unit from an
	# older installer leaves it stopped. Either way the service step below restarts
	# it. If activation is interrupted, the
	# durable state refuses startup until a retry completes the installation.
else
	info "no daemon was running"
fi

# No daemon can start until the complete staged payload is in place. An
# interrupted activation leaves a non-ready state and is repaired by a retry.
mkdir -p "$APP_DIR"
cp "$TMP/daemon.js" "$TMP/package.json" "$APP_DIR/"
# Optional assets introduced by newer server releases.
for asset in desktop.js desktop-wallpaper.png install-browser.sh; do
    if [ -f "$TMP/$asset" ]; then cp "$TMP/$asset" "$APP_DIR/"; fi
done
rm -rf "$APP_DIR/node_modules"
mv "$TMP/node_modules" "$APP_DIR/node_modules"
# -------------------------------------------------------------- launcher ----

step "[6/7] install the 'ateam' launcher on the login PATH"
# Node is pinned by absolute path: the launcher must use the SAME runtime the
# natives were installed for, whatever a login shell's PATH happens to resolve.
printf '#!/bin/sh\nexec %s "%s/cli.js" "$@"\n' "$NODE" "$APP_DIR" >"$BIN_DIR/ateam"
chmod +x "$BIN_DIR/ateam"

# Clients connect with `bash -lc 'exec ateam attach --stdio'`, so what matters is
# the LOGIN shell's PATH. Bash reads only the first of these that exists.
if ! bash -lc 'command -v ateam' >/dev/null 2>&1; then
	PROFILE="$HOME/.profile"
	for f in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
		if [ -f "$f" ]; then
			PROFILE="$f"
			break
		fi
	done
	{
		echo ''
		echo '# added by the ateam installer'
		echo 'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH" ;; esac'
	} >>"$PROFILE"
	info "added ~/.local/bin to the login PATH via $PROFILE"
	bash -lc 'command -v ateam' >/dev/null 2>&1 || die "ateam still not on the login PATH ($PROFILE)"
fi
info "login shell resolves: $(bash -lc 'command -v ateam')"

# Before the service starts, so a box that comes up locked lets that device in. An
# engine older than `--add-device` says so and leaves the box as it was.
if [ -n "${ATEAM_PAIR_DEVICE:-}" ]; then
	if "$BIN_DIR/ateam" pair --add-device "$ATEAM_PAIR_DEVICE" --label "${ATEAM_PAIR_LABEL:-Phone}"; then
		info "paired with ${ATEAM_PAIR_LABEL:-Phone}"
	else
		info "WARNING: couldn't pair ${ATEAM_PAIR_LABEL:-Phone} with this box"
	fi
fi


# ------------------------------------------------------------ browser -------

# Only an explicit request installs it. New-box clients pass --browser by
# default; reconnects and engine upgrades do not change the user's choice, but
# they do keep an installed browser's TaskWindow at the version they pin.
# Before starting the engine: a phone can launch its first task as soon as the
# engine answers. Never fetch main's script for a different/pinned engine release.
if [ "$WANT_BROWSER" = 1 ]; then
	step "install the browser (--browser)"
	mkdir -p "$DATA_DIR"
	if [ ! -f "$TMP/install-browser.sh" ]; then
		info "WARNING: this engine release has no bundled browser installer; update Ateam to include the browser"
	elif ATEAM_DATA_DIR="$DATA_DIR" bash "$APP_DIR/install-browser.sh" >"$DATA_DIR/browser-install.log" 2>&1; then
		info "browser ready"
	else
		info "WARNING: browser setup failed; terminal work is available. See $DATA_DIR/browser-install.log and retry from the Browser panel"
		tail -5 "$DATA_DIR/browser-install.log"
	fi
elif [ -s "$DATA_DIR/browser/vnc-password" ] && [ -f "$TMP/install-browser.sh" ] &&
	grep -qF -- '--taskwindow-only' "$APP_DIR/install-browser.sh"; then
	# A browser installed earlier moves to the TaskWindow this release pins, so a
	# box's TaskWindow is updated by updating the box and never by hand. Only
	# TaskWindow: Chrome, apt and the desktop are left alone. An installer without
	# --taskwindow-only (an older release) would run the whole install instead, so
	# it is skipped. A failure keeps the TaskWindow already there and the update goes on.
	step "update the browser's TaskWindow"
	if TW_LOG="$(ATEAM_DATA_DIR="$DATA_DIR" bash "$APP_DIR/install-browser.sh" --taskwindow-only 2>&1)"; then
		info "$(printf '%s\n' "$TW_LOG" | tail -1 | sed 's/^ *//')"
	else
		info "WARNING: TaskWindow wasn't updated; the browser keeps the one it has. See $DATA_DIR/browser-install.log"
		printf '%s\n' "$TW_LOG" | tail -3
	fi
	printf '%s\n' "$TW_LOG" >>"$DATA_DIR/browser-install.log"
fi

install_state starting
exec 9>&-

if [ "$SPRITE_PLAN" = migrate ]; then
	step "move the Sprite service to the keeper loop (no agent is running)"
	"$SPRITE_ENV" services delete ateam >/dev/null 2>&1 || true
	sleep 1
fi
if [ "$SPRITE_PLAN" = migrate ] || [ "$SPRITE_PLAN" = create ]; then
	"$SPRITE_ENV" services create ateam --cmd bash --args "-lc,$KEEPER" --no-stream >/dev/null
	info "the ateam service now keeps the engine running, and starts it when the Sprite boots"
fi
# Under the keeper the new engine comes from the loop. Wait for it to own the
# socket before reporting service readiness.
if [ "$SPRITE_PLAN" = keeper ] || [ "$SPRITE_PLAN" = migrate ] || [ "$SPRITE_PLAN" = create ]; then
	KEPT=""
	for _ in $(seq 1 40); do
		if ss -lx 2>/dev/null | grep -F "$RPC_SOCK" >/dev/null && [ -n "$(daemon_pid)" ]; then
			KEPT=1
			break
		fi
		sleep 1
	done
	if [ -z "$KEPT" ]; then die "the Sprite's keeper loop didn't bring the engine up: sprite-env services get ateam"; fi
fi

# ------------------------------------------------------------------ gh ------

# The GitHub CLI, so the box can clone/push your repos AND we can derive your git
# identity from your account (below). Installed as a user-local binary — NO sudo:
# some boxes have no passwordless sudo, and the rest of this script is sudo-free.
# Non-fatal: a box with no gh can still run non-GitHub work.
if ! bash -lc 'command -v gh' >/dev/null 2>&1; then
	step "install the GitHub CLI (gh)"
	GH_ARCH="$(uname -m)"
	case "$GH_ARCH" in x86_64) GH_ARCH=amd64 ;; aarch64 | arm64) GH_ARCH=arm64 ;; esac
	# The tag comes from where github.com/…/releases/latest redirects (…/releases/tag/vX.Y.Z),
	# not from api.github.com: the API allows 60 unauthenticated calls an hour per IP,
	# which image builds sharing an egress IP can run out of. No pipeline, so nothing
	# can race under pipefail, and `|| true` keeps a failed lookup from aborting the
	# install. Any other final URL leaves the tag empty, which skips gh.
	GH_URL="$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/cli/cli/releases/latest || true)"
	case "$GH_URL" in */releases/tag/v*) GH_TAG="${GH_URL##*/}" ;; *) GH_TAG="" ;; esac
	if [ -z "$GH_TAG" ]; then
		info "could not look up the latest gh release, so clone/push will need it installed later"
	else
		GH_TMP="$(mktemp -d)"
		if curl -fsSL "https://github.com/cli/cli/releases/download/${GH_TAG}/gh_${GH_TAG#v}_linux_${GH_ARCH}.tar.gz" |
			tar -xz -C "$GH_TMP" 2>/dev/null; then
			cp "$GH_TMP"/gh_*/bin/gh "$BIN_DIR/gh" && chmod +x "$BIN_DIR/gh"
			info "gh installed ($("$BIN_DIR/gh" --version | head -1))"
		else
			info "could not download gh — clone/push will need it installed later"
		fi
		rm -rf "$GH_TMP"
	fi
fi

# -------------------------------------------------------------- service ----

# Opt-in (`install.sh --service`). Without it the daemon is started on demand by
# the first `ateam attach`, which is enough for the desktop but NOT for the phone:
# the WebSocket only exists once a daemon is already running, and nothing brings
# one back after a reboot. A box that already runs the engine as a service keeps
# it on a plain re-run; reconnects must continue using that supervisor.
if [ "$WANT_SERVICE" = 0 ] && [ "$SVC_MGR" = systemd ] && { [ -f "$SYS_UNIT" ] || [ -f "$USER_UNIT" ]; }; then
	WANT_SERVICE=1
fi

if [ "$SVC_MGR" = sprite ]; then
	# Settled before the old daemon stopped: see "Sprite service" above.
	if [ "$SPRITE_PLAN" = outside ]; then
		info "NOTE: this Sprite's ateam service predates the keeper loop, and agents are"
		info "running, so it was left alone. Re-run this installer when no agent is running"
		info "to move it; until then an engine crash restarts the service and ends them."
	fi
elif [ "$WANT_SERVICE" = 1 ]; then
	if [ "$SVC_MGR" != systemd ]; then
		die "no systemd (and not a Sprite) on this box: start 'ateam daemon' from your own init instead"
	fi

	# A SYSTEM unit whenever we can escalate without a password, a user unit otherwise.
	# A user unit cannot protect this daemon, for three reasons that only bite under
	# memory pressure — exactly when you need it most:
	#   1. `user@.service` ships OOMScoreAdjust=100, which every user service inherits.
	#      That makes a ~40MB daemon a MORE attractive kernel OOM victim than the
	#      400MB agents it supervises (they sit at 0). Precisely backwards.
	#   2. A negative OOMScoreAdjust cannot fix that from a user unit: lowering the
	#      score needs CAP_SYS_RESOURCE, and systemd SILENTLY IGNORES the setting
	#      rather than failing — the unit starts and the value never lands, so the
	#      line reads as protection while doing nothing.
	#   3. A user unit dies with the systemd user manager. If that manager is itself
	#      OOM-killed, linger does NOT bring it back; only a new login does.
	# The desktop survives all three — it re-launches a daemon over SSH on demand.
	# THE PHONE CANNOT: the WebSocket only exists once a daemon is already running,
	# so for the iOS app this is the difference between a 3s restart and a box that
	# stays dark until someone opens a laptop.
	if sudo -n true 2>/dev/null; then
		SERVICE_SCOPE=system
		UNIT="$SYS_UNIT"
		SYSTEMCTL="sudo systemctl"
		step "install the system service"
	else
		SERVICE_SCOPE=user
		UNIT="$USER_UNIT"
		SYSTEMCTL="systemctl --user"
		step "install the user service"
		mkdir -p "$(dirname "$UNIT")"
	fi

	# WS_ADDR was resolved before the old daemon stopped (see "phone address"), so
	# the unit keeps carrying the address the box already used.

	emit_unit() {
		echo '[Unit]'
		echo 'Description=Ateam engine daemon'
		if [ "$SERVICE_SCOPE" = system ]; then
			# The WS listener binds the Tailscale IP, so that address must exist
			# before the bind. If it doesn't yet, the listener retries in the
			# background until it does. (Meaningless in a user unit:
			# network-online.target lives in the SYSTEM manager, not the user one.)
			echo 'Wants=network-online.target'
			echo 'After=network-online.target tailscaled.service'
		fi
		# systemd gives up PERMANENTLY after 5 starts in 10s by default. A burst of
		# OOM kills exhausts that budget, and then nothing ever restarts the daemon
		# — the phone's only ingress stays down until a human logs in. Retry forever.
		echo 'StartLimitIntervalSec=0'
		echo ''
		echo '[Service]'
		# A LOGIN shell: agent CLIs are discovered with `which` against this
		# process's own PATH, and a bare unit PATH resolves none of them.
		echo "ExecStart=/bin/bash -lc 'exec ateam daemon --supervised'"
		if [ "$SERVICE_SCOPE" = system ]; then
			echo "User=$(id -un)"
			# NOT %h: in a system unit that expands to root's home, not User='s.
			echo "WorkingDirectory=$HOME"
			# What every distro already does for control-plane daemons (udevd -1000,
			# dbus -900, journald -250). This one owns the box's only phone ingress,
			# so the kernel should reap a 400MB agent before it. System scope only —
			# see the note above on why this line is worthless in a user unit.
			echo 'OOMScoreAdjust=-500'
		else
			echo 'WorkingDirectory=%h'
		fi
		# The PTY daemon is a DETACHED child holding every live agent session.
		# `detached` escapes the process group, NOT the cgroup — under the default
		# KillMode=control-group a restart would kill every running agent. Kill
		# only the main process so sessions survive, exactly as they do today.
		echo 'KillMode=process'
		# NOT `always`: `ateam daemon` exits 0 when another daemon already owns the
		# socket, and always-restart would turn that into a hot loop — one that
		# StartLimitIntervalSec=0 above would never brake. An OOM kill is a SIGKILL,
		# which counts as a failure, so self-healing is unaffected.
		echo 'Restart=on-failure'
		# systemd counts a death by SIGHUP, SIGINT, SIGTERM or SIGPIPE as a clean exit,
		# so on-failure alone left the engine down whenever something on the box sent
		# it one. Agents do: they free a port for their own dev server by killing
		# whatever listens on it, and 8787 (the phone's port) is also wrangler dev's
		# default. This restarts those deaths too. `systemctl stop` and `restart` are
		# not affected, and the exit 0 of a daemon that bows out still is not restarted.
		echo 'RestartForceExitStatus=SIGHUP SIGINT SIGTERM SIGPIPE'
		echo 'RestartSec=2'
		if [ -n "$WS_ADDR" ]; then echo "Environment=ATEAM_WS_ADDR=$WS_ADDR"; fi
		echo ''
		echo '[Install]'
		if [ "$SERVICE_SCOPE" = system ]; then
			echo 'WantedBy=multi-user.target'
		else
			echo 'WantedBy=default.target'
		fi
	}
	if [ "$SERVICE_SCOPE" = system ]; then
		emit_unit | sudo tee "$UNIT" >/dev/null
	else
		emit_unit >"$UNIT"
	fi
	info "wrote $UNIT"

	# Upgrading an older install: the user unit must stop owning the socket, or the
	# two race for it. Live agents are unaffected — they sit outside this unit's
	# cgroup and the PTY daemon holding them is never touched.
	if [ "$SERVICE_SCOPE" = system ] && [ -f "$USER_UNIT" ]; then
		if systemctl --user is-active --quiet ateam.service 2>/dev/null ||
			systemctl --user is-enabled --quiet ateam.service 2>/dev/null; then
			info "migrating the existing user service to a system service"
			systemctl --user disable --now ateam.service >/dev/null 2>&1 || true
		fi
	fi

	if [ "$SERVICE_SCOPE" = user ]; then
		# Keep the user manager alive with no login session, so the daemon comes back
		# after a reboot. Unprivileged: polkit's set-self-linger allows this for your
		# OWN user (set-user-linger, for someone else's, is the one needing admin).
		loginctl enable-linger 2>/dev/null || info "could not enable linger — the service won't start on boot"
	fi
	$SYSTEMCTL daemon-reload
	$SYSTEMCTL enable ateam.service >/dev/null 2>&1 || true

	# The startup gate and supervisor marker prevent a reconnect from creating an
    # intermediate daemon. Restart the actual service, then verify that process.
	$SYSTEMCTL restart ateam.service

	# Prove the SERVICE is what answers now, and that it answers with the dist just
	# installed. `is-active` alone passed happily while a stale daemon held the
	# socket, which is precisely how the old protocol survived an "upgrade".
	SVC_PID=""
	for _ in 1 2 3 4 5 6 7 8 9 10; do
		sleep 1
		if $SYSTEMCTL is-active --quiet ateam.service; then
			SVC_PID="$($SYSTEMCTL show -p MainPID --value ateam.service)"
			if [ "$SVC_PID" != 0 ] && [ "$SVC_PID" = "$(daemon_pid)" ]; then break; fi
            SVC_PID=""
		fi
	done
	if [ -z "$SVC_PID" ]; then die "service failed to start: $SYSTEMCTL status ateam"; fi
	if [ -n "$OLD_PID" ] && [ "$SVC_PID" = "$OLD_PID" ]; then
		die "pid $OLD_PID survived the restart, so the service is still the OLD dist"
	fi
	HELLO="$(handshake)"
	case "$HELLO" in
	*protocolVersion*) info "service active (pid $SVC_PID); starts on boot" ;;
	*) die "service is up but the handshake failed: ${HELLO:-<no reply>} ($SYSTEMCTL status ateam)" ;;
	esac
	info "serving: $HELLO"

	# A runaway process must not freeze the box. The kernel's OOM killer acts only once
	# memory AND swap are both gone, and until then the box swaps without end: on
	# 2026-12-18 one agent's runaway test (9.1 GB) kept a 16 GB box swapping for 22
	# minutes, every agent, this engine and Tailscale frozen with it, the phone and the
	# Mac unable to reach it, before the kernel killed it. earlyoom, with its package
	# defaults, ends the largest process once available memory and free swap are both
	# under 10%, and passes over this daemon thanks to the OOMScoreAdjust above. Not
	# systemd-oomd: it kills whole cgroups, and every agent on a box shares the PTY
	# daemon's, so it would end them all at once. Installed once: a re-run leaves an
	# installed earlyoom as it is, so an owner who turned it off keeps it off. Never
	# fatal: without it the box works as it did before.
	if [ "$SERVICE_SCOPE" = system ]; then
		if ! command -v earlyoom >/dev/null 2>&1; then
			step "install earlyoom (ends a runaway process before it freezes the box)"
			if ! command -v apt-get >/dev/null 2>&1; then
				info "WARNING: no apt-get on this box: install earlyoom with its package manager"
			else
				# Best effort: one broken third-party source fails `update` without
				# stopping the install, which then decides.
				sudo apt-get -o DPkg::Lock::Timeout=60 update -qq >/dev/null 2>&1 || true
				if sudo DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=60 \
					install -y -qq earlyoom >/dev/null 2>&1; then
					sudo systemctl enable --now earlyoom.service >/dev/null 2>&1 || true
				else
					info "WARNING: apt-get could not install earlyoom (sudo apt-get install earlyoom shows why)"
				fi
			fi
		fi
		if systemctl is-active --quiet earlyoom.service; then
			info "earlyoom active: a runaway process is ended before it freezes the box"
		elif command -v earlyoom >/dev/null 2>&1; then
			info "earlyoom is installed but not running: sudo systemctl enable --now earlyoom"
		fi
	fi

	if [ "$SERVICE_SCOPE" = user ]; then
		info ""
		info "NOTE: installed as a USER service — no passwordless sudo on this box."
		info "The daemon is then a preferred kernel OOM victim and dies with the"
		info "systemd user manager, which only a new login restarts. The desktop"
		info "recovers on its own over SSH; the iOS app cannot. Grant sudo and"
		info "re-run this installer to upgrade it to a system service."
	fi
fi

# Unmanaged installs explicitly start one daemon. Verification itself never starts
# one, and managed installs are started only by their existing supervisor.
if [ ! -s "$APP_DIR/service-owner" ]; then
    mkdir -p "$DATA_DIR"
    nohup setsid "$BIN_DIR/ateam" daemon > "$DATA_DIR/daemon.log" 2>&1 < /dev/null &
fi
# -------------------------------------------------------------- verify ------

step "[7/7] verify the handshake"
# Connect-only verification of the process started by the chosen owner.
HELLO="$(handshake)"
case "$HELLO" in
*protocolVersion*) info "OK  $HELLO" ;;
*) die "handshake failed: ${HELLO:-<no reply>}" ;;
esac
# The one assertion that catches a silent no-op upgrade: the process answering
# must not be the one that predates this install. A handshake alone cannot tell
# the difference, which is why every stale box still reported a healthy install.
NEW_PID="$(daemon_pid)"
if [ -n "$OLD_PID" ] && [ "$NEW_PID" = "$OLD_PID" ]; then
	die "pid $OLD_PID survived, so this box is still serving the OLD dist: stop it and re-run"
fi

# ----------------------------------------------------------- phone port -----

# Checked rather than assumed: a daemon that came up without the address answered
# every handshake above and still left the phone dark. A warning, not a failure:
# the listener keeps retrying until Tailscale has the address, so a box whose
# tailnet is still coming up gets there on its own. grep without -q reads all of
# its input, so `pipefail` can't turn a match into a SIGPIPE'd failure.
if [ -n "$WS_ADDR" ] && command -v ss >/dev/null; then
	LISTENING=""
	for _ in 1 2 3 4 5 6 7 8 9 10; do
		if ss -ltn 2>/dev/null | awk 'NR > 1 { print $4 }' | grep -xF "$WS_ADDR" >/dev/null; then
			LISTENING=1
			break
		fi
		sleep 1
	done
	if [ -n "$LISTENING" ]; then
		info "phone listener up on $WS_ADDR"
	else
		info "WARNING: nothing listens on $WS_ADDR yet, so the phone can't connect (is Tailscale up?)"
	fi
fi

# ------------------------------------------------------------ readiness -----

# Everything below needs a human (a name, a browser login), so it is reported,
# never guessed at.
step "readiness"
# Probe the interactive login shell first (loads ~/.bashrc / nvm), falling back
# to non-interactive -lc. Marker isolates the resolved path from rc output.
shell_which() {
	local out
	out="$(DISABLE_AUTO_UPDATE=true ZSH_TMUX_AUTOSTART=false ZSH_TMUX_AUTOSTARTED=true \
		bash -ilc 'p=$(command -v -- "$1" 2>/dev/null) && printf "\n__ATEAM_BIN__%s\n" "$p"' _ "$1" </dev/null 2>/dev/null |
		sed -n 's/^__ATEAM_BIN__//p' | tail -n 1)"
	if [ -n "$out" ]; then
		printf '%s\n' "$out"
		return 0
	fi
	bash -lc 'command -v -- "$1"' _ "$1" </dev/null 2>/dev/null || true
}
have() { [ -n "$(shell_which "$1")" ]; }
mark() { [ "$1" = ok ] && printf '    [ok] %s\n' "$2" || printf '    [--] %s\n' "$2"; }

# gh auth does NOT set your commit identity, so derive it from the authenticated
# GitHub account — one `gh auth login` then covers BOTH clone/push access and the
# commit author. Runs on any re-run after you've signed in.
GH_BIN="$(shell_which gh)"
# A box image's own stand-in identity counts as unset: commits made under it are
# credited to no one. Sprites ship `Sprite <noreply@sprites.dev>` (as github-access.ts).
placeholder_identity() { [ "$(git config --global user.email || true)" = noreply@sprites.dev ]; }
if { placeholder_identity || [ -z "$(git config --global user.name || true)" ] ||
	[ -z "$(git config --global user.email || true)" ]; } &&
	[ -n "$GH_BIN" ] && "$GH_BIN" auth status >/dev/null 2>&1; then
	GH_NAME="$("$GH_BIN" api user -q '.name // .login' 2>/dev/null || true)"
	GH_EMAIL="$("$GH_BIN" api user -q '"\(.id)+\(.login)@users.noreply.github.com"' 2>/dev/null || true)"
	[ -n "$GH_NAME" ] && git config --global user.name "$GH_NAME"
	[ -n "$GH_EMAIL" ] && git config --global user.email "$GH_EMAIL"
fi
if placeholder_identity; then
	mark no "git identity: the image's stand-in ($(git config --global user.name) <$(git config --global user.email)>)"
	info '     credits commits to no one. It sets itself from your account once GitHub is connected'
elif [ -n "$(git config --global user.name || true)" ] && [ -n "$(git config --global user.email || true)" ]; then
	mark ok "git identity ($(git config --global user.name) <$(git config --global user.email)>)"
else
	mark no 'git identity: sets itself once GitHub is connected, or by hand:'
	info '     git config --global user.name "you"; git config --global user.email "you@example.com"'
fi

if [ -n "$GH_BIN" ] && "$GH_BIN" auth status >/dev/null 2>&1; then
	mark ok "GitHub signed in ($("$GH_BIN" api user -q .login 2>/dev/null))"
else
	mark no 'GitHub: connect it from Ateam (Settings → Boxes, the set-up checklist, or the box card on the phone)'
	info '     with a fine-grained token for this box'"'"'s repos. Or here: gh auth login (reaches every repo you can)'
fi

AGENTS=""
for a in claude codex; do
	if have "$a"; then AGENTS="$AGENTS $a"; fi
done
if [ -n "$AGENTS" ]; then
	mark ok "agent CLIs on the login PATH:$AGENTS"
else
	mark no 'no agent CLI found — install at least one (e.g. claude) and log into it'
fi

if command -v tailscale >/dev/null && tailscale status >/dev/null 2>&1; then
	mark ok "tailscale up ($(tailscale ip -4 2>/dev/null | head -1))"
	# Approved from a link, a box is a user's device, and its key expires (180 days by
	# default): then the phone loses it with no error. A tagged box has no expiry.
	TS_EXPIRY="$(tailscale status --json --peers=false 2>/dev/null | sed -n 's/.*"KeyExpiry": *"\([^"]*\)".*/\1/p' | head -1 || true)"
	if [ -n "$TS_EXPIRY" ]; then
		mark no "Tailscale drops this box from your tailnet on ${TS_EXPIRY%%T*}. Turn its key expiry off:"
		info '     Tailscale admin → Machines → this box → ⋯ → Disable key expiry'
	fi
else
	mark no 'tailscale: how Ateam Go reaches this box. Re-run this installer with --tailscale'
fi

# Where other devices reach the phone's port: the address itself, or, for an engine
# on loopback behind Tailscale Serve, the box's tailnet address, which Serve forwards.
PHONE_AT="$WS_ADDR"
case "$WS_ADDR" in
127.0.0.1:* | localhost:*)
	TS_NOW="${TS_IP:-$(tailscale ip -4 2>/dev/null | head -1 || true)}"
	if [ -n "$TS_NOW" ]; then PHONE_AT="$TS_NOW:${WS_ADDR##*:}"; fi
	;;
esac

# The phone's WebSocket serves only devices paired with the box once it's private,
# which a new box is from its first start (pairing.ts, LOCK_NEW_BOXES in cli.ts). An
# older box can still be open. Say which it is. A private box nothing is paired with
# yet gets the code its first device pairs with: this terminal may be the only way in.
FIRST_CODE=""
if [ -n "$WS_ADDR" ]; then
	if grep -qs '"locked": true' "$DATA_DIR/pairings.json"; then
		mark ok 'private to paired devices (pair another from Ateam, or with: ateam pair)'
		if grep -qs '"devices": \[\]' "$DATA_DIR/pairings.json"; then
			FIRST_CODE="$(ATEAM_DATA_DIR="$DATA_DIR" "$BIN_DIR/ateam" pair 2>/dev/null | sed -n 's/^Pairing code: //p' | head -1 || true)"
		fi
	else
		mark no "open to any device that can reach $PHONE_AT: make it private from Ateam"
		info '     (Settings → Boxes → Access on a Mac, or Make private on its card in Ateam Go)'
	fi
fi

cat <<EOF

Installed. From your Mac, add this box to ~/.ssh/config, then pick it in Ateam's
connection switcher. Clients connect with:

    bash -lc 'exec ateam attach --stdio'
EOF
if [ -n "$TS_IP" ] && [ -n "$WS_ADDR" ]; then
	printf '\nAteam Go reaches it at %s on your tailnet.\n' "$PHONE_AT"
fi
if [ -n "$FIRST_CODE" ]; then
	printf '\nPair your first device with code %s: enter it in Ateam (Ateam Go, or Add a box on\na Mac) within 10 minutes. It works once; `ateam pair` makes another.\n' "$FIRST_CODE"
fi

}

# The lock lives here, not in a particular caller: curl, desktop, cloud-init and
# system:update all serialize. --close prevents installer children (including a
# detached daemon) from inheriting the operation lock after the installer exits.
for arg in "$@"; do
    case "$arg" in --service|--tailscale|--browser) ;; *) printf '\n!! unknown option: %s (the options are --service, --tailscale and --browser)\n' "$arg" >&2; exit 1 ;; esac
done
[ "$(id -u)" != 0 ] || { echo '!! run this as the user that will own the agents, not as root' >&2; exit 1; }
command -v flock >/dev/null || { echo '!! flock (util-linux) is required' >&2; exit 1; }
# The payload is shared by every data directory under this account.
INSTALL_DIR="$HOME/ateam-app"
mkdir -p "$INSTALL_DIR"
export -f install_main
flock -n -E 75 --close "$INSTALL_DIR/install.lock" bash -c 'install_main "$@"' bash "$@"
