// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwapp's tearing check (node/README.md, Native GPU apps): an X window
// (xcb) the size given whose every frame is one colour, cycling red, green,
// blue, presented through the driver's X11 WSI (FIFO, or IMMEDIATE with
// --immediate). A picture of it with two colours tore (tear-check.py reads
// kwapp's stream). Prints the frames presented and a present's mean time.
//
//   cc -O2 tear.c -o tear -lvulkan -lxcb
//   kwapp --size 3840x2160 -- ./tear 3840 2160 30 | python3 tear-check.py
#define VK_USE_PLATFORM_XCB_KHR
#include <vulkan/vulkan.h>
#include <xcb/xcb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define CHECK(x) do { VkResult r_ = (x); if (r_ != VK_SUCCESS) { fprintf(stderr, "%s: %d\n", #x, r_); exit(1); } } while (0)

int main(int argc, char **argv)
{
	if (argc < 4) {
		fprintf(stderr, "usage: tear WIDTH HEIGHT SECONDS [--immediate]\n");
		return 2;
	}
	const uint32_t W = (uint32_t)atoi(argv[1]), H = (uint32_t)atoi(argv[2]);
	double secs = atof(argv[3]);
	int immediate = argc > 4 && !strcmp(argv[4], "--immediate");
	xcb_connection_t *c = xcb_connect(NULL, NULL);
	xcb_screen_t *s = xcb_setup_roots_iterator(xcb_get_setup(c)).data;
	xcb_window_t win = xcb_generate_id(c);
	xcb_create_window(c, XCB_COPY_FROM_PARENT, win, s->root, 0, 0, W, H, 0, XCB_WINDOW_CLASS_INPUT_OUTPUT, s->root_visual, 0, NULL);
	xcb_map_window(c, win);
	xcb_flush(c);

	const char *iext[] = { VK_KHR_SURFACE_EXTENSION_NAME, VK_KHR_XCB_SURFACE_EXTENSION_NAME };
	VkInstance inst;
	CHECK(vkCreateInstance(&(VkInstanceCreateInfo){ .sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO,
		.pApplicationInfo = &(VkApplicationInfo){ .sType = VK_STRUCTURE_TYPE_APPLICATION_INFO, .apiVersion = VK_API_VERSION_1_1 },
		.enabledExtensionCount = 2, .ppEnabledExtensionNames = iext }, NULL, &inst));
	VkSurfaceKHR surf;
	CHECK(vkCreateXcbSurfaceKHR(inst, &(VkXcbSurfaceCreateInfoKHR){ .sType = VK_STRUCTURE_TYPE_XCB_SURFACE_CREATE_INFO_KHR, .connection = c, .window = win }, NULL, &surf));
	uint32_t n = 8;
	VkPhysicalDevice pds[8], pd = VK_NULL_HANDLE;
	CHECK(vkEnumeratePhysicalDevices(inst, &n, pds));
	for (uint32_t i = 0; i < n; i++) {
		VkPhysicalDeviceProperties p;
		vkGetPhysicalDeviceProperties(pds[i], &p);
		if (p.deviceType == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU || pd == VK_NULL_HANDLE) {
			pd = pds[i];
			if (p.deviceType == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU) {
				fprintf(stderr, "tear: %s\n", p.deviceName);
				break;
			}
		}
	}
	VkBool32 ok = VK_FALSE;
	CHECK(vkGetPhysicalDeviceSurfaceSupportKHR(pd, 0, surf, &ok));
	if (!ok) {
		fprintf(stderr, "tear: queue family 0 cannot present\n");
		return 1;
	}
	const char *dext[] = { VK_KHR_SWAPCHAIN_EXTENSION_NAME };
	VkDevice dev;
	CHECK(vkCreateDevice(pd, &(VkDeviceCreateInfo){ .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .queueCreateInfoCount = 1,
		.pQueueCreateInfos = &(VkDeviceQueueCreateInfo){ .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueCount = 1, .pQueuePriorities = &(float){ 1 } },
		.enabledExtensionCount = 1, .ppEnabledExtensionNames = dext }, NULL, &dev));
	VkQueue q;
	vkGetDeviceQueue(dev, 0, 0, &q);
	VkSurfaceCapabilitiesKHR caps;
	CHECK(vkGetPhysicalDeviceSurfaceCapabilitiesKHR(pd, surf, &caps));
	VkSwapchainKHR sc;
	CHECK(vkCreateSwapchainKHR(dev, &(VkSwapchainCreateInfoKHR){ .sType = VK_STRUCTURE_TYPE_SWAPCHAIN_CREATE_INFO_KHR, .surface = surf,
		.minImageCount = caps.minImageCount < 3 && caps.maxImageCount >= 3 ? 3 : caps.minImageCount, .imageFormat = VK_FORMAT_B8G8R8A8_UNORM,
		.imageColorSpace = VK_COLOR_SPACE_SRGB_NONLINEAR_KHR, .imageExtent = { W, H }, .imageArrayLayers = 1,
		.imageUsage = VK_IMAGE_USAGE_TRANSFER_DST_BIT, .preTransform = VK_SURFACE_TRANSFORM_IDENTITY_BIT_KHR,
		.compositeAlpha = VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR, .presentMode = immediate ? VK_PRESENT_MODE_IMMEDIATE_KHR : VK_PRESENT_MODE_FIFO_KHR, .clipped = VK_TRUE }, NULL, &sc));
	uint32_t ni = 8;
	VkImage imgs[8];
	CHECK(vkGetSwapchainImagesKHR(dev, sc, &ni, imgs));
	VkCommandPool pool;
	CHECK(vkCreateCommandPool(dev, &(VkCommandPoolCreateInfo){ .sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO,
		.flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT }, NULL, &pool));
	VkCommandBuffer cb;
	CHECK(vkAllocateCommandBuffers(dev, &(VkCommandBufferAllocateInfo){ .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO,
		.commandPool = pool, .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY, .commandBufferCount = 1 }, &cb));
	VkSemaphore got, done;
	VkSemaphoreCreateInfo sci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO };
	CHECK(vkCreateSemaphore(dev, &sci, NULL, &got));
	CHECK(vkCreateSemaphore(dev, &sci, NULL, &done));
	VkFence fence;
	CHECK(vkCreateFence(dev, &(VkFenceCreateInfo){ .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO }, NULL, &fence));

	const VkClearColorValue colours[3] = { { .float32 = { 1, 0, 0, 1 } }, { .float32 = { 0, 1, 0, 1 } }, { .float32 = { 0, 0, 1, 1 } } };
	const VkImageSubresourceRange all = { VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1 };
	struct timespec t0, t;
	clock_gettime(CLOCK_MONOTONIC, &t0);
	unsigned frames = 0;
	double present_ms = 0;
	do {
		uint32_t i;
		CHECK(vkAcquireNextImageKHR(dev, sc, UINT64_MAX, got, VK_NULL_HANDLE, &i));
		CHECK(vkBeginCommandBuffer(cb, &(VkCommandBufferBeginInfo){ .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO }));
		VkImageMemoryBarrier b = { .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER, .dstAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT,
			.oldLayout = VK_IMAGE_LAYOUT_UNDEFINED, .newLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL,
			.srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .image = imgs[i], .subresourceRange = all };
		vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 1, &b);
		vkCmdClearColorImage(cb, imgs[i], VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, &colours[frames % 3], 1, &all);
		b.srcAccessMask = VK_ACCESS_TRANSFER_WRITE_BIT;
		b.dstAccessMask = 0;
		b.oldLayout = VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL;
		b.newLayout = VK_IMAGE_LAYOUT_PRESENT_SRC_KHR;
		vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT, 0, 0, NULL, 0, NULL, 1, &b);
		CHECK(vkEndCommandBuffer(cb));
		CHECK(vkQueueSubmit(q, 1, &(VkSubmitInfo){ .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .waitSemaphoreCount = 1, .pWaitSemaphores = &got,
			.pWaitDstStageMask = &(VkPipelineStageFlags){ VK_PIPELINE_STAGE_TRANSFER_BIT }, .commandBufferCount = 1, .pCommandBuffers = &cb,
			.signalSemaphoreCount = 1, .pSignalSemaphores = &done }, fence));
		struct timespec p0, p1;
		clock_gettime(CLOCK_MONOTONIC, &p0);
		CHECK(vkQueuePresentKHR(q, &(VkPresentInfoKHR){ .sType = VK_STRUCTURE_TYPE_PRESENT_INFO_KHR, .waitSemaphoreCount = 1,
			.pWaitSemaphores = &done, .swapchainCount = 1, .pSwapchains = &sc, .pImageIndices = &i }));
		clock_gettime(CLOCK_MONOTONIC, &p1);
		present_ms += (p1.tv_sec - p0.tv_sec) * 1e3 + (p1.tv_nsec - p0.tv_nsec) / 1e6;
		CHECK(vkWaitForFences(dev, 1, &fence, VK_TRUE, UINT64_MAX));
		CHECK(vkResetFences(dev, 1, &fence));
		frames++;
		clock_gettime(CLOCK_MONOTONIC, &t);
	} while ((t.tv_sec - t0.tv_sec) + (t.tv_nsec - t0.tv_nsec) / 1e9 < secs);
	fprintf(stderr, "tear: %u frames, %.0f a second, a present %.1f ms\n", frames, frames / secs, present_ms / frames);
	vkDeviceWaitIdle(dev);
	return 0;
}
