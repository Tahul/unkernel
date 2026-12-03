#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Remote CPUs and swap against local ones (node/README.md, Measurements):
# boots Debian with one kwnode core and runs the same workloads pinned to
# CPU 0 (local) and CPU 2 (the node's), then a pipeline's output checked
# 20 times on the node's CPU. Prints one RES line per CPU and a CHECK line.
#
#   node/bench/remote.sh 'ws://HOST:7443/#token=SECRET' [--swap]
#
# --swap adds a sort under memory pressure (--mem 256) on the node's swap,
# against a swap file on the data disk (vendor/build/bench-swap.img).
# KWNODE_NET on the node simulates a link (node/PROTOCOL.md).
set -euo pipefail
url="${1:?usage: node/bench/remote.sh URL [--swap]}"
swap="${2:-}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"

work=$(cat <<'EOF'
t() { s=$(date +%s%N); timeout 600 "$@" >/dev/null 2>&1; echo $(( ($(date +%s%N)-s)/1000000 )); }
for c in 0 2; do
  a=$(t taskset -c $c dd if=/dev/zero of=/dev/null bs=1 count=1000)
  b=$(t taskset -c $c awk 'BEGIN{x=0;for(i=0;i<300000;i++)x+=i%7}')
  f=$(t taskset -c $c sh -c '/bin/true; /bin/true; /bin/true')
  p=$(t taskset -c $c sh -c 'seq 1 2000 | sort -r | md5sum')
  echo "RES cpu$c syscalls2000_ms=$a awk_ms=$b fork3_ms=$f pipeline_ms=$p"
done
want=$(seq 1 2000 | sort -r | md5sum); ok=0
for i in $(seq 1 20); do [ "$(taskset -c 2 sh -c 'seq 1 2000 | sort -r | md5sum' 2>&1)" = "$want" ] && ok=$((ok+1)); done
echo "CHECK pipeline on the node's CPU: $ok of 20 correct"
EOF
)
mem=()
data=()
if [ "$swap" = --swap ]; then
	mem=(--mem 256)
	data=(--data vendor/build/bench-swap.img)
	work+=$(cat <<'EOF'

seq 1 3000000 | sed 's/$/ lorem ipsum payload text/' > /data/big.txt
swapoff -a; fallocate -l 600M /data/swapfile; chmod 600 /data/swapfile; mkswap /data/swapfile >/dev/null
for kind in local remote; do
  sync; echo 3 > /proc/sys/vm/drop_caches
  if [ $kind = local ]; then swapon /data/swapfile; else swapon /dev/wdc; fi
  echo "RES swap-$kind sort_ms=$(t sh -c 'sort -S 240M /data/big.txt | md5sum')"
  swapoff -a
done
EOF
)
fi
b64=$(printf '%s\n' "$work" | base64 | tr -d '\n')
node js/cli.ts --distro debian --cpus 2 --user root ${mem[@]+"${mem[@]}"} ${data[@]+"${data[@]}"} --node "$url" --node-cores 1 \
	--input "sleep 3\necho $b64 | base64 -d > /tmp/bench.sh\nbash /tmp/bench.sh\npoweroff -f\n" </dev/null 2>&1 |
	grep -a -E 'RES |CHECK |round trip' | sed 's/.*\(RES \|CHECK \)/\1/'
