#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# A macOS node (node/README.md, macOS nodes), once, as root:
#
#   sudo node/macos/install.sh [KWNODE [CONFIG]]
#
# KWNODE: the kwnode binary (default zig-out/bin/kwnode); CONFIG: a
# kwnode.toml to install (default: the one installed before, else a new one
# with a random token, exec on, and the services a guest's NFS mounts need).
# Makes the standard user kwuser (KWUSER_PASSWORD: its password, which also
# turns auto-login on for it; else sysadminctl asks for one, and auto-login is
# left to you), installs kwnode to /usr/local/bin, its LaunchAgent in
# kwuser's GUI session, the shared volumes' exports for 127.0.0.1 (all users
# mapped to kwuser) and nfsd's MOUNT port, and kwdisplay (macOS apps and
# simulators in tabs: node/DISPLAY.md; KWDISPLAY_APP, default
# node/macos/kwdisplay/.build/kwdisplay.app, made by its build.sh; skipped
# if missing) with its LaunchAgent. Run again after changing the volumes.
# DRY_RUN=1: print what would be written and run, change nothing.
set -eu

USER_NAME=kwuser
HOME_DIR=/Users/$USER_NAME
LABEL=dev.unkernel.kwnode
MOUNT_PORT=4049
BIN=/usr/local/bin/kwnode
CFG_DIR=$HOME_DIR/.config/kwnode
CFG=$CFG_DIR/kwnode.toml
PLIST=$HOME_DIR/Library/LaunchAgents/$LABEL.plist
SRC_BIN=${1:-zig-out/bin/kwnode}
SRC_APP=${KWDISPLAY_APP:-node/macos/kwdisplay/.build/kwdisplay.app}
# A fixed path: the Screen Recording and Accessibility grants belong to it.
APP_DIR="/Library/Application Support/unkernel"
APP_LABEL=dev.unkernel.kwdisplay
APP_PLIST=$HOME_DIR/Library/LaunchAgents/$APP_LABEL.plist
SOCK="$HOME_DIR/Library/Application Support/kwdisplay/kwdisplay.sock"
WT_PORT=7444
SRC_CFG=${2:-}
DRY=${DRY_RUN:-}

die() { echo "install.sh: $*" >&2; exit 1; }
run() { if [ -n "$DRY" ]; then echo "+ $*"; else "$@"; fi; }
# write FILE MODE OWNER: stdin to FILE.
write() {
	if [ -n "$DRY" ]; then echo "--- $1 ($2, $3)"; cat; echo "---"; return; fi
	cat > "$1.kwtmp" && chmod "$2" "$1.kwtmp" && chown "$3" "$1.kwtmp" && mv "$1.kwtmp" "$1"
}
# replace FILE: FILE without its "# kwnode begin" .. "# kwnode end" block, then stdin as the block.
replace_block() {
	{ [ -f "$1" ] && sed '/^# kwnode begin$/,/^# kwnode end$/d' "$1"; echo "# kwnode begin"; cat; echo "# kwnode end"; } > "${TMPDIR:-/tmp}/kwnode-block.$$"
	write "$1" 644 root:wheel < "${TMPDIR:-/tmp}/kwnode-block.$$"
	rm -f "${TMPDIR:-/tmp}/kwnode-block.$$"
}

[ "$(uname -s)" = Darwin ] || die "macOS only"
[ -n "$DRY" ] || [ "$(id -u)" = 0 ] || die "run it with sudo"
[ -x "$SRC_BIN" ] || die "no kwnode at $SRC_BIN (zig build first, or name it)"

# --- the user -----------------------------------------------------------------------
if ! id "$USER_NAME" >/dev/null 2>&1; then
	run sysadminctl -addUser "$USER_NAME" -fullName "kwnode" -home "$HOME_DIR" -shell /bin/zsh -password "${KWUSER_PASSWORD:--}"
fi
[ -n "$DRY" ] || [ -d "$HOME_DIR" ] || createhomedir -c -u "$USER_NAME" >/dev/null
if [ -n "${KWUSER_PASSWORD:-}" ]; then
	run sysadminctl -autologin set -userName "$USER_NAME" -password "$KWUSER_PASSWORD"
fi
GROUP=$(id -gn "$USER_NAME" 2>/dev/null || echo staff)
OWNER=$USER_NAME:$GROUP
run install -d -o "$USER_NAME" -g "$GROUP" -m 700 "$CFG_DIR"
run install -d -o "$USER_NAME" -g "$GROUP" -m 755 "$HOME_DIR/Library/LaunchAgents" "$HOME_DIR/Library/Logs"

# --- kwnode and its config ----------------------------------------------------------
run install -d -m 755 /usr/local/bin
run install -m 755 "$SRC_BIN" "$BIN"
if [ -n "$SRC_CFG" ]; then
	write "$CFG" 600 "$OWNER" < "$SRC_CFG"
elif [ ! -f "$CFG" ]; then
	write "$CFG" 600 "$OWNER" <<EOF
# kwnode.toml (node/README.md; macOS nodes)
cores = $(sysctl -n hw.perflevel0.logicalcpu 2>/dev/null || echo 1)
ram = "$(( $(sysctl -n hw.memsize) / 4 >> 30 ))G"
listen = "0.0.0.0:7443"
token = "$(openssl rand -hex 24)"
name = "$(scutil --get LocalHostName 2>/dev/null | tr -c 'A-Za-z0-9._-\n' - || echo mac)"
exec = true
# NFSv3 (macOS has no NFSv4 server): 2049, and mountd at $MOUNT_PORT (as port:$MOUNT_PORT).
services = ["nfs=tcp:127.0.0.1:2049", "port=tcp:127.0.0.1:$MOUNT_PORT-$MOUNT_PORT"]
volumes = ["kw=$HOME_DIR/kw:/kw"]
# kwdisplay's socket: macOS apps and simulators in tabs (node/DISPLAY.md).
display = "unix:$SOCK"
EOF
fi

# --- the LaunchAgent: kwuser's GUI session (Aqua), restarted if it ends -------------------
write "$PLIST" 644 "$OWNER" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$LABEL</string>
	<key>ProgramArguments</key>
	<array><string>$BIN</string><string>--config</string><string>$CFG</string></array>
	<key>WorkingDirectory</key><string>$HOME_DIR</string>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>LimitLoadToSessionType</key><string>Aqua</string>
	<key>ProcessType</key><string>Interactive</string>
	<key>StandardOutPath</key><string>$HOME_DIR/Library/Logs/kwnode.log</string>
	<key>StandardErrorPath</key><string>$HOME_DIR/Library/Logs/kwnode.log</string>
</dict>
</plist>
EOF

# --- kwdisplay: its app (a fixed path) and LaunchAgent, in the same GUI session -----------
if [ -d "$SRC_APP" ]; then
	run install -d -m 755 "$APP_DIR"
	run rm -rf "$APP_DIR/kwdisplay.app"
	run cp -R "$SRC_APP" "$APP_DIR/kwdisplay.app"
	write "$APP_PLIST" 644 "$OWNER" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$APP_LABEL</string>
	<key>ProgramArguments</key>
	<array><string>$APP_DIR/kwdisplay.app/Contents/MacOS/kwdisplay</string><string>--socket</string><string>$SOCK</string><string>--wt-port</string><string>$WT_PORT</string><string>--pointer</string><string>hid</string></array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>LimitLoadToSessionType</key><string>Aqua</string>
	<key>ProcessType</key><string>Interactive</string>
	<key>StandardOutPath</key><string>$HOME_DIR/Library/Logs/kwdisplay.log</string>
	<key>StandardErrorPath</key><string>$HOME_DIR/Library/Logs/kwdisplay.log</string>
</dict>
</plist>
EOF
	if [ -f "$CFG" ] && ! grep -q '^display[[:space:]]*=' "$CFG" 2>/dev/null; then
		echo "install.sh: $CFG has no display key: add display = \"unix:$SOCK\"" >&2
	fi
else
	echo "install.sh: no kwdisplay at $SRC_APP (node/macos/kwdisplay/build.sh): macOS apps not installed" >&2
fi

# --- the shared volumes: exported to 127.0.0.1 (the node's relay), every user as kwuser ---------
# Entries NAME=DIR[:SIZE][:/GUEST/PATH][:block]; block ones are images, not exported.
CFG_TEXT=$(if [ -n "$SRC_CFG" ]; then cat "$SRC_CFG"; elif [ -f "$CFG" ]; then cat "$CFG"; fi)
DIRS=$(printf '%s\n' "$CFG_TEXT" | sed -n 's/^[[:space:]]*volumes[[:space:]]*=[[:space:]]*\[\(.*\)\].*/\1/p' |
	grep -o '"[^"]*"' | tr -d '"' | grep -v ':block$' | grep -v ':block:' | sed 's/^[^=]*=//; s/:.*//' || true)
EXPORTS=""
for d in $DIRS; do
	case $d in *[!A-Za-z0-9._/-]*) die "volume directory $d: only [A-Za-z0-9._/-] in exported paths" ;; esac
	run install -d -o "$USER_NAME" -g "$GROUP" -m 755 "$d"
	real=$( (cd "$d" 2>/dev/null && pwd -P) || echo "$d")
	# exports(5): one line per file system and host.
	fs=$(df -P "$d" 2>/dev/null | awk 'NR == 2 { print $NF }')
	[ -n "$fs" ] || fs=/
	EXPORTS="$EXPORTS$fs $real
"
done
if [ -n "$EXPORTS" ]; then
	printf '%s' "$EXPORTS" | awk -v opts="-mapall=$USER_NAME 127.0.0.1" '
		{ dirs[$1] = dirs[$1] " " $2 }
		END { for (fs in dirs) print substr(dirs[fs], 2), opts }' | replace_block /etc/exports
	# MOUNT on a fixed port, the relay's: from an unprivileged port (kwnode is not root).
	printf 'nfs.server.mount.port = %s\nnfs.server.mount.require_resv_port = 0\n' "$MOUNT_PORT" | replace_block /etc/nfs.conf
	run nfsd checkexports
	run nfsd enable
	if nfsd status 2>/dev/null | grep -q 'is running'; then run nfsd restart; else run nfsd start; fi
fi

# --- start (now, if kwuser is logged in; else at its next login) ------------------------
UID_N=$(id -u "$USER_NAME" 2>/dev/null || echo 0)
if [ "$UID_N" != 0 ] && launchctl print "gui/$UID_N" >/dev/null 2>&1; then
	run launchctl bootout "gui/$UID_N/$LABEL" 2>/dev/null || true
	run launchctl bootstrap "gui/$UID_N" "$PLIST"
	if [ -f "$APP_PLIST" ]; then
		run launchctl bootout "gui/$UID_N/$APP_LABEL" 2>/dev/null || true
		run launchctl bootstrap "gui/$UID_N" "$APP_PLIST"
	fi
fi

cat <<EOF

kwnode: $BIN, config $CFG, log $HOME_DIR/Library/Logs/kwnode.log
(the log's "url:" line holds the token: kwnode prints it at each start).
EOF
if [ -z "${KWUSER_PASSWORD:-}" ]; then
	cat <<EOF
Auto-login (kwnode runs in $USER_NAME's GUI session, after a reboot too):
  sudo sysadminctl -autologin set -userName $USER_NAME -password PASSWORD
EOF
fi
cat <<EOF
Permissions: none for EXEC. Shared volumes outside $HOME_DIR's Desktop,
Documents and Downloads need none; for those, give /sbin/nfsd Full Disk
Access (System Settings, Privacy & Security). Programs that ask for
Accessibility, Screen Recording or Automation ask in $USER_NAME's session.
kwdisplay (log $HOME_DIR/Library/Logs/kwdisplay.log) needs Screen Recording
and Accessibility for $APP_DIR/kwdisplay.app, approved once in
$USER_NAME's session (Screen Sharing on a headless Mac; a rebuilt app
asks again), and UDP port $WT_PORT open to tabs (WebTransport; without it
its media goes over kwnode's WebSocket).
EOF
