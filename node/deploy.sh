#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Puts this checkout's node side on Linux machines that already run it as
# systemd units (node/README.md): builds kwnode on BUILD (a Linux x86_64
# machine with the repository's toolchain), then on each HOST replaces
# what its units run and restarts them:
# - kwnode.service: the binary its ExecStart names (the old one kept as
#   .prev);
# - kwhead.service: node/head and the two SDK files it imports, in its
#   WorkingDirectory's app/;
# - the GPU relays (kwvk-relay, kwgl-relay, kwnode-smi): js/, node/, test/,
#   vk/ and gl/ in their WorkingDirectory (its vendor/ and node_modules/
#   stay; pnpm install brings node_modules/ to pnpm-lock.yaml);
# - /usr/local/bin/kwapp where it exists.
# Each unit is checked active afterwards; the first that is not stops the
# script with its last log lines.
#
#   node/deploy.sh BUILD HOST...   (ssh host names; BUILD may be a HOST too)
#
# KW_SRC: the checkout on BUILD (default /root/unkernel-rebased);
# KW_WASMTIME: the Wasmtime C API there, for kwnode's executor (default
# $KW_SRC/vendor/toolchain/wasmtime-v51.0.1-x86_64-linux-c-api).
set -eu
[ $# -ge 2 ] || { sed -n '/^#   node/p' "$0" | sed 's/^# *//'; exit 2; }
root=$(cd "$(dirname "$0")/.." && pwd)
build=$1
shift
src=${KW_SRC:-/root/unkernel-rebased}
wt=${KW_WASMTIME:-$src/vendor/toolchain/wasmtime-v51.0.1-x86_64-linux-c-api}
say() { printf '== %s\n' "$*"; }

say "sources to $build:$src"
rsync -az --delete --exclude .git --exclude vendor --exclude node_modules --exclude .zig-cache --exclude zig-out \
	--exclude web/.output --exclude web/kernel --exclude node/macos/kwwt/target --exclude node/macos/kwwt/lib \
	--exclude node/macos/kwdisplay/.build "$root/" "$build:$src/"

say "kwnode on $build"
ssh "$build" "cd '$src' && PATH=\$PWD/vendor/toolchain/zig-x86_64-linux-0.16.0:\$PATH zig build -Dwasmtime='$wt' >/dev/null && ./zig-out/bin/kwnode --help >/dev/null 2>&1; ls -l zig-out/bin/kwnode"

# A unit's property, empty when the unit does not exist.
prop() { ssh "$1" "systemctl show -p $3 --value $2 2>/dev/null" | head -1; }
check() {
	sleep 2
	if ! ssh "$1" "systemctl is-active --quiet $2"; then
		ssh "$1" "journalctl -u $2 -n 20 --no-pager" >&2
		echo "deploy: $2 on $1 is not running" >&2
		exit 1
	fi
	echo "   $2 active"
}

for host in "$@"; do
	say "$host"
	exec_start=$(prop "$host" kwnode.service ExecStart)
	bin=$(printf '%s\n' "$exec_start" | sed -n 's/.*path=\([^ ;]*\).*/\1/p')
	if [ -n "$bin" ]; then
		scp -3 -q "$build:$src/zig-out/bin/kwnode" "$host:$bin.new"
		ssh "$host" "[ -e '$bin' ] && cp -p '$bin' '$bin.prev'; mv '$bin.new' '$bin' && systemctl restart kwnode"
		check "$host" kwnode
	fi
	dir=$(prop "$host" kwhead.service WorkingDirectory)
	if [ -n "$dir" ] && [ "$dir" != "/" ]; then
		ssh "$host" "rm -rf '$dir/app.prev' && cp -a '$dir/app' '$dir/app.prev' && mkdir -p '$dir/app/js/core' '$dir/app/node/head'"
		rsync -az --delete "$root/node/head/" "$host:$dir/app/node/head/"
		rsync -az "$root/js/core/kwnode.ts" "$root/js/core/kwhead.ts" "$host:$dir/app/js/core/"
		ssh "$host" "systemctl restart kwhead"
		check "$host" kwhead
	fi
	relays=""
	for u in kwvk-relay kwgl-relay kwnode-smi; do
		d=$(prop "$host" $u.service WorkingDirectory)
		[ -n "$d" ] && [ "$d" != "/" ] && relays="$relays $u" && tree=$d
	done
	if [ -n "$relays" ]; then
		for d in js node test vk gl; do
			rsync -az --delete --exclude node_modules --exclude macos "$root/$d/" "$host:$tree/$d/"
		done
		rsync -az "$root/package.json" "$root/pnpm-lock.yaml" "$root/pnpm-workspace.yaml" "$host:$tree/"
		rsync -az "$root/web/package.json" "$host:$tree/web/"
		ssh "$host" "cd '$tree' && PATH=\$PWD/vendor/toolchain/node-v24.23.0-linux-x64/bin:\$PATH npx -y pnpm install --frozen-lockfile >/dev/null"
		for u in $relays; do
			ssh "$host" "systemctl restart $u"
			check "$host" $u
		done
	fi
	if ssh "$host" "[ -e /usr/local/bin/kwapp ]"; then
		scp -q "$root/node/kwapp" "$host:/usr/local/bin/kwapp"
		echo "   kwapp updated"
	fi
done
say "done"
