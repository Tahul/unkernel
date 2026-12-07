// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwvk mapped-memory test: a large host-visible buffer kept mapped (64 MiB,
// or argv[1] MiB) with a few bytes written between submits, as DDNet and
// ggml do. Each step copies what was written into a small mapped buffer and
// compares: writes flushed by vkFlushMappedMemoryRanges (the whole memory,
// or the range written) and by the submit alone, a write flushed only in
// part, a page written in two places and copied in two submits, and
// read(2) and pread(2) straight into the mapping (which must not fail with
// EFAULT), and a write after the memory was unmapped and mapped again.
// Prints the mean flush and submit times. Then runs again with KWVK_SCAN=1,
// the ICD's path without write tracking (every mapped byte diffed). Exit 0
// when both runs pass.
#include "vk-common.h"

#include <fcntl.h>
#include <time.h>
#include <unistd.h>

#define SMALL 65536
#define STEPS 100

static struct ctx c;
static VkBuffer big, small;
static VkDeviceMemory bigmem, smallmem;
static uint8_t *bp, *sp;
static VkDeviceSize bigsize;
static VkCommandPool pool;
static VkCommandBuffer cb;
static VkFence fence;
static int bad;
static double flush_ms, range_ms, submit_ms;

static double now_ms(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static void flush_all(void)
{
	VkMappedMemoryRange r = {.sType = VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE, .memory = bigmem, .size = VK_WHOLE_SIZE};
	double t0 = now_ms();
	CHECK(vkFlushMappedMemoryRanges(c.dev, 1, &r));
	flush_ms += now_ms() - t0;
}

static void flush_range(VkDeviceSize off, VkDeviceSize n)
{
	VkMappedMemoryRange r = {.sType = VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE, .memory = bigmem, .offset = off, .size = n};
	double t0 = now_ms();
	CHECK(vkFlushMappedMemoryRanges(c.dev, 1, &r));
	range_ms += now_ms() - t0;
}

/* copies [off, off + n) of the big buffer to the start of the small one and
 * compares it with what the CPU wrote there */
static void check_copy(const char *what, VkDeviceSize off, VkDeviceSize n)
{
	CHECK(vkResetCommandBuffer(cb, 0));
	VkCommandBufferBeginInfo bi = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO, .flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT};
	CHECK(vkBeginCommandBuffer(cb, &bi));
	VkBufferCopy region = {off, 0, n};
	vkCmdCopyBuffer(cb, big, small, 1, &region);
	CHECK(vkEndCommandBuffer(cb));
	VkSubmitInfo si = {.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb};
	double t0 = now_ms();
	CHECK(vkQueueSubmit(c.queue, 1, &si, fence));
	submit_ms += now_ms() - t0;
	CHECK(vkWaitForFences(c.dev, 1, &fence, VK_TRUE, UINT64_MAX));
	CHECK(vkResetFences(c.dev, 1, &fence));
	VkMappedMemoryRange r = {.sType = VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE, .memory = smallmem, .size = VK_WHOLE_SIZE};
	CHECK(vkInvalidateMappedMemoryRanges(c.dev, 1, &r));
	if (memcmp(sp, bp + off, n)) {
		VkDeviceSize i = 0;
		while (sp[i] == bp[off + i])
			i++;
		if (bad < 5)
			fprintf(stderr, "vk-mapped: %s: byte %llu of [%llu, +%llu) is %u, want %u\n", what, (unsigned long long)i,
				(unsigned long long)off, (unsigned long long)n, sp[i], bp[off + i]);
		bad++;
	}
}

static void fill(uint8_t *p, size_t n, uint32_t seed)
{
	for (size_t i = 0; i < n; i++) {
		seed = seed * 1103515245 + 12345;
		p[i] = (uint8_t)(seed >> 16);
	}
}

int main(int argc, char **argv)
{
	bigsize = (VkDeviceSize)(argc > 1 ? atoi(argv[1]) : 64) << 20;
	ctx_init(&c, "vk-mapped");
	host_buffer(&c, bigsize, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, &big, &bigmem);
	host_buffer(&c, SMALL, VK_BUFFER_USAGE_TRANSFER_DST_BIT, &small, &smallmem);
	CHECK(vkMapMemory(c.dev, bigmem, 0, VK_WHOLE_SIZE, 0, (void **)&bp));
	CHECK(vkMapMemory(c.dev, smallmem, 0, VK_WHOLE_SIZE, 0, (void **)&sp));
	VkCommandPoolCreateInfo pci = {.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO,
		.flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT, .queueFamilyIndex = 0};
	CHECK(vkCreateCommandPool(c.dev, &pci, NULL, &pool));
	VkCommandBufferAllocateInfo ai = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = pool,
		.level = VK_COMMAND_BUFFER_LEVEL_PRIMARY, .commandBufferCount = 1};
	CHECK(vkAllocateCommandBuffers(c.dev, &ai, &cb));
	VkFenceCreateInfo fci = {.sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO};
	CHECK(vkCreateFence(c.dev, &fci, NULL, &fence));

	/* the whole buffer once: an upload */
	fill(bp, bigsize, 1);
	double t0 = now_ms();
	flush_all();
	double upload_ms = now_ms() - t0;
	check_copy("upload, start", 0, SMALL);
	check_copy("upload, end", bigsize - SMALL, SMALL);
	flush_ms = 0;

	/* a few bytes each step, at offsets spread over the buffer */
	for (int k = 0; k < STEPS; k++) {
		VkDeviceSize off = ((VkDeviceSize)k * 7919 * 4096 + (VkDeviceSize)k * 52) % (bigsize - 4096);
		fill(bp + off, 64, 100 + k);
		if (k % 4 == 1)
			flush_all();
		else if (k % 4 == 3)
			flush_range(off, 64);
		/* else the submit flushes what its copy reads */
		check_copy(k % 4 == 1 ? "whole flush" : k % 4 == 3 ? "range flush" : "submit flush", off, 64);
	}
	double step_flush = flush_ms / (STEPS / 4), step_range = range_ms / (STEPS / 4), step_submit = submit_ms / (STEPS + 2);

	/* a range flush that leaves part of the write out: the submit sends the rest */
	VkDeviceSize part = bigsize / 3 & ~(VkDeviceSize)4095;
	fill(bp + part + 4000, 200, 6);
	flush_range(part + 4000, 32);
	check_copy("write flushed in part", part + 4000, 200);

	/* two writes in one page, copied by two submits: the second must still
	 * find the write the first one's range left out */
	VkDeviceSize pg = bigsize / 2 & ~(VkDeviceSize)4095;
	fill(bp + pg + 16, 32, 7);
	fill(bp + pg + 3000, 32, 8);
	check_copy("first half of a page", pg, 64);
	check_copy("rest of that page", pg + 2048, 2048);

	/* the kernel writes the mapping: read(2) and pread(2) from a file, across
	 * page boundaries */
	char path[] = "/tmp/vk-mapped-XXXXXX";
	int fd = mkstemp(path);
	if (fd < 0) {
		perror("vk-mapped: mkstemp");
		return 1;
	}
	unlink(path);
	static uint8_t file[3 * 4096 + 100];
	fill(file, sizeof file, 9);
	if (write(fd, file, sizeof file) != (ssize_t)sizeof file || lseek(fd, 0, SEEK_SET) != 0) {
		perror("vk-mapped: write");
		return 1;
	}
	VkDeviceSize roff = bigsize / 4 + 4000;
	ssize_t n = read(fd, bp + roff, sizeof file);
	if (n != (ssize_t)sizeof file) {
		fprintf(stderr, "vk-mapped: read into the mapping: %zd (%m)\n", n);
		bad++;
	}
	check_copy("read(2) into the mapping", roff, sizeof file);
	flush_all();
	n = pread(fd, bp + roff + 1, 4096, 4);
	if (n != 4096) {
		fprintf(stderr, "vk-mapped: pread into the mapping: %zd (%m)\n", n);
		bad++;
	}
	flush_all();
	check_copy("pread(2) into the mapping", roff, sizeof file);
	close(fd);

	/* unmapped and mapped again: the last-sent copy is made again from the shadow */
	vkUnmapMemory(c.dev, bigmem);
	CHECK(vkMapMemory(c.dev, bigmem, 0, VK_WHOLE_SIZE, 0, (void **)&bp));
	fill(bp + bigsize / 5, 64, 10);
	check_copy("a write after mapping again", bigsize / 5, 64);

	vkUnmapMemory(c.dev, smallmem);
	vkUnmapMemory(c.dev, bigmem);
	vkDestroyFence(c.dev, fence, NULL);
	vkDestroyCommandPool(c.dev, pool, NULL);
	vkDestroyBuffer(c.dev, big, NULL);
	vkDestroyBuffer(c.dev, small, NULL);
	vkFreeMemory(c.dev, bigmem, NULL);
	vkFreeMemory(c.dev, smallmem, NULL);
	vkDestroyDevice(c.dev, NULL);
	vkDestroyInstance(c.inst, NULL);
	const char *mode = getenv("KWVK_SCAN") ? "every byte diffed" : "write tracking";
	printf("vk-mapped (%s): %llu MiB mapped: upload flush %.1f ms; 64 bytes a step: whole flush %.3f ms, range flush %.3f ms, submit %.3f ms\n",
	       mode, (unsigned long long)(bigsize >> 20), upload_ms, step_flush, step_range, step_submit);
	printf("vk-mapped (%s): %s (%d wrong)\n", mode, bad ? "FAIL" : "ok", bad);
	if (bad)
		return 1;
	if (!getenv("KWVK_SCAN")) {
		fflush(stdout);
		setenv("KWVK_SCAN", "1", 1);
		execv("/proc/self/exe", argv);
		perror("vk-mapped: exec");
		return 1;
	}
	return 0;
}
