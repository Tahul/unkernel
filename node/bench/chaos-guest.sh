#!/bin/bash
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# The guest side of node/bench/chaos.mjs (README.md in this directory,
# Reliability): workloads that use one node (NODE) at once, each a loop
# of short checked iterations, then a recovery phase. chaos.mjs prepends
# the settings below and boots a Debian guest (root) with the test head.
# Lines starting "@@ " are for chaos.mjs; times are the host's receipt.
#
#   @@ READY                       every workload ran an iteration: the fault may come
#   @@ W NAME FAIL rc=N it=K       an iteration failed (the first failure ends the loop)
#   @@ W NAME OK it=K              the loop saw /tmp/stop with no failure
#   @@ W NAME HUNG ...             no end 15 s after /tmp/stop: its processes' states
#   @@ R NAME rc=N ms=T | HUNG     the recovery phase: one iteration, 60 s at most
#
# Settings: NODE (t-power | t-ipseity), OTHER (the other node), CPU (its remote CPU), SWAP (its
# swap device), OTHER_SWAP, GPU (1: t-power serves the guest's GPU and
# /kw), P1 (seconds after READY that phase 1 ends), WORK (the workloads).

: "${NODE:?}" "${OTHER:?}" "${CPU:?}" "${SWAP:?}" "${OTHER_SWAP:?}" "${P1:=60}" "${GPU:=0}"
: "${WORK:=cpu swap kwrun docker nfs gpu smi}"
rm -f /tmp/stop /tmp/end.* /tmp/it.*
mkdir -p /tmp/w
ms() { date +%s%3N; }

# --- one iteration of each workload: the command's status, else 99 when its output is wrong ---
# expect WANT CMD...: runs CMD, its stdout must be WANT.
expect() { local want=$1 out rc; shift; out=$("$@"); rc=$?; [ $rc != 0 ] && return $rc; [ "$out" = "$want" ] || { echo "got: $out" | tail -c 100; return 99; }; }
it_cpu() { expect 3000 taskset -c "$CPU" sh -c 'i=0; while [ $i -lt 3000 ]; do i=$((i+1)); done; echo $i'; }
it_kwrun() { expect 210 kwrun -n --on "$NODE" sh -c 's=0; for i in $(seq 20); do s=$((s+i)); sleep 0.05; done; echo $s'; }
it_docker() { expect 15 docker --context "$NODE" run --rm --name "kwchaos-$-$RANDOM" alpine sh -c 'sleep 2; echo $((1+2+3+4+5))'; }
it_nfs() {
	local f=/kw/home/root/chaos/g$$.$RANDOM
	head -c 262144 /dev/urandom > /tmp/w/nfs.src && dd if=/tmp/w/nfs.src of="$f" bs=64k conv=fsync status=none &&
		echo 3 > /proc/sys/vm/drop_caches && cmp -s /tmp/w/nfs.src "$f" && rm -f "$f"
}
# The guest's Vulkan port (vsock 1018, the node's renderer): a hello and its answer.
it_gpu() {
	perl -e 'use Socket; socket(my $s, 40, SOCK_STREAM, 0) or die "socket $!\n"; connect($s, pack("S S L L C4", 40, 0, 1018, 2, 0,0,0,0)) or die "connect $!\n";
		my $j = q({"op":"hello","r":1,"version":1,"subgroupSize":32}); my $p = $j . ("\0" x ((4 - length($j) % 4) % 4));
		syswrite($s, pack("L L", length($p), length($j)) . $p);
		sub rd { my ($n) = @_; my $b = ""; while (length($b) < $n) { sysread($s, my $c, $n - length($b)) or die "eof\n"; $b .= $c } $b }
		my ($t) = unpack("L", rd(8)); rd($t) =~ /"adapter"/ or die "no adapter\n"; sleep 1'
}
it_smi() { local o; o=$(nvidia-smi -L) || return; case $o in *"RTX 4090"*) ;; *) return 99;; esac; }
# Memory that lives in the node's swap: a hog on a local CPU, its pages checked at random.
swap_hog() {
	taskset -c 0-1 perl -e '$|=1; my @a; for my $i (0..109) { $a[$i] = pack("N",$i) x (1<<20) } print "alloc\n";
		my $n = 0; while (!-e "/tmp/stop") { for (1..200) { my $i = int(rand(110)); my $o = int(rand(1<<20)) * 4;
		substr($a[$i], $o, 4) eq pack("N",$i) or die "bad page $i $o\n"; } $n++; print "it $n\n" if $n % 5 == 0 } print "done $n\n"'
}

loop() {
	local name=$1 n=0 rc
	while [ ! -e /tmp/stop ]; do
		"it_$name" > "/tmp/w/$name.out" 2>&1
		rc=$?
		if [ $rc != 0 ]; then echo "@@ W $name FAIL rc=$rc it=$n $(tail -c 200 "/tmp/w/$name.out" | tr '\n' '|')"; echo "$rc" > "/tmp/end.$name"; return; fi
		n=$((n+1)); echo $n > "/tmp/it.$name"
	done
	echo "@@ W $name OK it=$n"; echo 0 > "/tmp/end.$name"
}

# --- phase 1 ------------------------------------------------------------------------
mkdir -p /kw/home/root/chaos
docker --context "$NODE" version >/dev/null 2>&1 || docker context ls >/dev/null 2>&1   # the shim installs docker-cli once
docker --context "$NODE" pull -q alpine >/dev/null 2>&1
# Only the node's swap with the hog; none without it (a swapped page of init's on a lost node panics the guest).
for s in $(awk 'NR>1 {print $1}' /proc/swaps); do case " $WORK " in *" swap "*) [ "$s" = "/dev/$SWAP" ] && continue;; esac; swapoff "$s"; done
echo "@@ SWAPS $(awk 'NR>1 {print $1}' /proc/swaps | tr '\n' ' ')"
for w in $WORK; do
	if [ "$w" = swap ]; then
		( swap_hog > /tmp/w/swap.out 2>&1; rc=$?; if [ $rc = 0 ]; then echo "@@ W swap OK $(tail -1 /tmp/w/swap.out)"; else echo "@@ W swap FAIL rc=$rc $(tail -c 200 /tmp/w/swap.out | tr '\n' '|')"; fi; echo $rc > /tmp/end.swap ) &
	else
		loop "$w" &
	fi
	echo $! > "/tmp/w/$w.pid"
done
# READY once each loop did an iteration (and the hog allocated and checked a round).
for i in $(seq 240); do
	ok=1
	for w in $WORK; do
		if [ "$w" = swap ]; then grep -q '^it ' /tmp/w/swap.out 2>/dev/null || ok=0; else [ -e "/tmp/it.$w" ] || [ -e "/tmp/end.$w" ] || ok=0; fi
	done
	[ $ok = 1 ] && break
	sleep 0.5
done
echo "@@ READY swapused=$(awk -v d="/dev/$SWAP" '$1==d {print $4}' /proc/swaps)"
sleep "$P1"
touch /tmp/stop
for i in $(seq 30); do
	left=0; for w in $WORK; do [ -e "/tmp/end.$w" ] || left=1; done
	[ $left = 0 ] && break; sleep 0.5
done
for w in $WORK; do
	[ -e "/tmp/end.$w" ] || echo "@@ W $w HUNG it=$(cat /tmp/it.$w 2>/dev/null) $(ps -eo stat=,wchan:24=,args= | grep -E 'taskset|kwrun|docker|dd |cmp |perl|nvidia-smi|cat ' | grep -v grep | head -4 | tr -s ' ' | tr '\n' '|')"
done
echo "@@ DMESG $(dmesg | grep -iE 'swap|I/O error|illegal|sigill|nfs|oom|killed process|segfault|blk' | tail -8 | tr '\n' '|' | cut -c1-900)"

# --- phase 2: after the node is back (chaos.mjs restarts it or heals the link) -------
rm -f /tmp/stop
check() {
	local name=$1 t0 pid
	t0=$(ms)
	( "it_$name" > "/tmp/w/r.$name.out" 2>&1; echo $? > "/tmp/w/r.$name.rc" ) &
	pid=$!
	for i in $(seq 600); do [ -e "/tmp/w/r.$name.rc" ] && break; sleep 0.1; done
	if [ -e "/tmp/w/r.$name.rc" ]; then echo "@@ R $name rc=$(cat "/tmp/w/r.$name.rc") ms=$(( $(ms) - t0 )) $(tail -c 120 "/tmp/w/r.$name.out" | tr '\n' '|')"
	else echo "@@ R $name HUNG $(ps -o stat=,wchan:24= --ppid $pid | tr -s ' ' | tr '\n' '|')"; fi
}
it_swap() { taskset -c 0-1 perl -e 'my @a; for my $i (0..109) { $a[$i] = pack("N",$i) x (1<<20) } for my $i (0..109) { substr($a[$i], 4096*100, 4) eq pack("N",$i) or die "bad $i\n" } print "ok\n"'; }
it_kwrun_other() { expect 20 kwrun -n --on "$OTHER" sh -c 'seq 20 | wc -l'; }
it_docker_other() { expect 15 docker --context "$OTHER" run --rm alpine sh -c 'echo $((1+2+3+4+5))'; }
it_cpu_local() { expect 3000 taskset -c 1 sh -c 'i=0; while [ $i -lt 3000 ]; do i=$((i+1)); done; echo $i'; }
echo "@@ PHASE2"
pids=
for w in $WORK kwrun_other docker_other cpu_local; do check "$w" & pids="$pids $!"; done
wait $pids
echo "@@ DONE"
