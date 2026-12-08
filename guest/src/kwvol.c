// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/*
 * kwvol: the guest's side of the kwnodes' volumes (node/README.md,
 * Volumes), `kwbox vol` in the base's kw layer (kwbox.c), as root:
 *
 *   kwvol notify    relays the nodes' changes to shared volumes: connects
 *                   to vsock port 1025 of the host and writes what it gets,
 *                   lines "KIND /PATH", to /proc/kw-notify (the kernel turns
 *                   them into inotify events), whole lines at a time; in
 *                   the background once connected, until the host closes.
 *   kwvol fscache DIR
 *                   binds the kernel's FS-Cache (cachefiles) to DIR, made if
 *                   missing, and keeps it bound in the background: NFS mounts
 *                   with -o fsc keep file data there across boots. The cache
 *                   stops growing while less than 30% of DIR's file system is
 *                   free (nothing is culled: it is meant for the data disk,
 *                   which the guest's own files come first on).
 *
 * Errors print "kwvol: WHAT: strerror" and exit 1.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

#define NOTIFY_PORT	1025

static int fail(const char *what)
{
	fprintf(stderr, "kwvol: %s: %s\n", what, strerror(errno));
	return 1;
}

/* Detach from the caller (kwtty waits for the command's end). */
static void background(void)
{
	if (fork() > 0)
		_exit(0);
	setsid();
	int null = open("/dev/null", O_RDWR);

	if (null >= 0) {
		dup2(null, 0);
		dup2(null, 1);
		dup2(null, 2);
		if (null > 2)
			close(null);
	}
}

static int write_all(int fd, const char *p, size_t n)
{
	while (n) {
		ssize_t w = write(fd, p, n);

		if (w < 0) {
			if (errno == EINTR)
				continue;
			return -1;
		}
		p += w;
		n -= w;
	}
	return 0;
}

static int notify(void)
{
	struct sockaddr_vm a = { .svm_family = AF_VSOCK, .svm_cid = VMADDR_CID_HOST, .svm_port = NOTIFY_PORT };
	static char buf[256 * 1024];
	size_t have = 0;
	int s, out, skip = 0;

	out = open("/proc/kw-notify", O_WRONLY | O_CLOEXEC);
	if (out < 0)
		return fail("/proc/kw-notify");
	s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (s < 0 || connect(s, (struct sockaddr *)&a, sizeof(a)))
		return fail("connect to the host");
	background();
	for (;;) {
		ssize_t n = read(s, buf + have, sizeof(buf) - have);
		char *end;

		if (n < 0 && errno == EINTR)
			continue;
		if (n <= 0)
			return 0;
		have += n;
		if (skip) {
			/* The rest of a dropped line, up to its newline. */
			char *nl = memchr(buf, '\n', have);

			if (!nl) {
				have = 0;
				continue;
			}
			skip = 0;
			memmove(buf, nl + 1, have - (nl + 1 - buf));
			have -= nl + 1 - buf;
		}
		end = memrchr(buf, '\n', have);
		if (!end) {
			/* A line longer than the buffer: dropped, to its newline. */
			if (have == sizeof(buf)) {
				have = 0;
				skip = 1;
			}
			continue;
		}
		/* The kernel takes up to 64 KiB a write: whole lines in pieces of that. */
		size_t done = 0, upto = end + 1 - buf;

		while (done < upto) {
			size_t piece = upto - done;

			if (piece > 60 * 1024) {
				char *nl = memrchr(buf + done, '\n', 60 * 1024);

				piece = nl ? (size_t)(nl + 1 - (buf + done)) : 60 * 1024;
			}
			write_all(out, buf + done, piece);
			done += piece;
		}
		memmove(buf, buf + upto, have - upto);
		have -= upto;
	}
}

static int fscache(const char *dir)
{
	static const char *const cmds[] = { "tag kw", "brun 40%", "bcull 35%", "bstop 30%", "frun 10%", "fcull 7%", "fstop 3%" };
	char line[4200];
	int fd;

	if (mkdir(dir, 0700) && errno != EEXIST)
		return fail(dir);
	fd = open("/dev/cachefiles", O_RDWR | O_CLOEXEC);
	if (fd < 0)
		return fail("/dev/cachefiles");
	snprintf(line, sizeof(line), "dir %s", dir);
	if (write(fd, line, strlen(line)) < 0)
		return fail("cachefiles dir");
	for (unsigned int i = 0; i < sizeof(cmds) / sizeof(cmds[0]); i++)
		if (write(fd, cmds[i], strlen(cmds[i])) < 0)
			return fail(cmds[i]);
	if (write(fd, "bind", 4) < 0)
		return fail("cachefiles bind");
	background();
	/* The cache lives while this holds the device; its state messages are read and ignored. */
	for (;;) {
		struct pollfd p = { .fd = fd, .events = POLLIN };

		if (poll(&p, 1, -1) > 0 && read(fd, line, sizeof(line)) < 0 && errno != EAGAIN && errno != EINTR)
			return 0;
	}
}

int main(int argc, char **argv)
{
	if (argc == 2 && !strcmp(argv[1], "notify"))
		return notify();
	if (argc == 3 && !strcmp(argv[1], "fscache"))
		return fscache(argv[2]);
	fprintf(stderr, "usage: kwbox vol notify | kwbox vol fscache DIR\n");
	return 2;
}
