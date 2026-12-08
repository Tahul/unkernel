/* SPDX-License-Identifier: GPL-2.0-or-later */
/* Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> */

/*
 * kwwt: a WebTransport (HTTP/3) server for kwdisplay's media and input
 * (node/DISPLAY.md, "WebTransport"). Hand-written; it mirrors src/lib.rs.
 *
 * Threading: callbacks run on the library's own threads (two tokio workers
 * named "kwwt"), possibly two at once for different sessions, and for one
 * session the stream and datagram callbacks may also run concurrently. They
 * must return quickly (copy the bytes, hand them to a queue) and must not
 * call kwwt_server_stop. Every other function may be called from any thread,
 * including from a callback, and never blocks (kwwt_server_stop excepted).
 * Data pointers passed to callbacks are valid only during the call.
 *
 * Errors are negative errno values (macOS <errno.h>).
 */

#ifndef KWWT_H
#define KWWT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct kwwt_server kwwt_server;

/* on_closed reasons */
#define KWWT_CLOSED_LOCAL   0 /* kwwt_close_session or kwwt_server_stop */
#define KWWT_CLOSED_PEER    1 /* the tab closed it (or went away cleanly) */
#define KWWT_CLOSED_TIMEOUT 2 /* nothing heard for 10 s */
#define KWWT_CLOSED_ERROR   3 /* protocol error, bad record */

typedef struct kwwt_callbacks {
    /* A session sent its token (u16 n + n bytes on its bidirectional
     * stream). Return true to accept: the session id is then live (it may
     * be sent to from within this call) until on_closed. False closes it;
     * no other callback follows for it. */
    bool (*on_session)(void *ctx, uint64_t session, const uint8_t *token, size_t n);
    /* One whole record from the bidirectional stream, in order, its
     * u32 length prefix included (u32 length, u8 type, payload). */
    void (*on_stream_data)(void *ctx, uint64_t session, const uint8_t *record, size_t n);
    /* One datagram (one record, as the tab framed it). */
    void (*on_datagram)(void *ctx, uint64_t session, const uint8_t *data, size_t n);
    /* Called exactly once per accepted session, last; from within
     * kwwt_server_stop (on its thread) for sessions still open then. */
    void (*on_closed)(void *ctx, uint64_t session, int reason);
} kwwt_callbacks;

typedef struct kwwt_stats {
    uint64_t rtt_us, min_rtt_us;
    uint64_t cwnd;                     /* congestion window, bytes */
    uint64_t bytes_sent, bytes_received; /* UDP payload bytes */
    uint64_t packets_sent, packets_lost, bytes_lost;
    uint64_t congestion_events;
    uint64_t pending_uni;              /* kwwt_send_uni bytes not yet acknowledged */
    uint64_t pending_stream;           /* kwwt_send_stream bytes not yet written */
    uint32_t mtu;
    uint32_t max_datagram;
} kwwt_stats;

/* Binds UDP `port` on all interfaces ([::], dual-stack; 0 picks one, see
 * kwwt_server_port) and serves WebTransport sessions on `path` (other
 * paths get 404). Makes a self-signed ECDSA P-256 certificate valid 13
 * days and writes the base64 of its SHA-256 (of the DER) to
 * out_cert_sha256_b64 (44 characters and a NUL; NULL to skip): the tab
 * passes the decoded bytes in serverCertificateHashes. ctx is passed to
 * every callback. NULL on failure: see kwwt_last_error. */
kwwt_server *kwwt_server_start(uint16_t port, const char *path, kwwt_callbacks cb,
                               void *ctx, char out_cert_sha256_b64[64]);

/* The last error of kwwt_server_start on this thread (valid until the next
 * kwwt call on it). */
const char *kwwt_last_error(void);

uint16_t kwwt_server_port(const kwwt_server *server);

/* Closes every session (each gets on_closed, LOCAL), the endpoint and the
 * threads. No callback runs after it returns; then ctx may be freed. Takes
 * up to ~1.3 s. Never call it from a callback. */
void kwwt_server_stop(kwwt_server *server);

/* Sends one record on a unidirectional stream of its own, finished after
 * it. Copies and queues: never blocks. Streams of higher priority go first;
 * equal ones in call order (use 0 for VIDEO_FRAME, -1 for TILE). Returns 0,
 * -ENOENT (no such session), -EAGAIN (back-pressure: more than the uni
 * limit, 2 MiB by default, sent on the session's uni streams is not yet
 * acknowledged; nothing was queued: drop the frame and make the next one
 * a key frame), -ENOTCONN (closing). A record larger than the limit is
 * taken when nothing is pending. */
int kwwt_send_uni(const kwwt_server *server, uint64_t session, const uint8_t *data,
                  size_t n, int32_t priority);

/* Sets the uni limit for every session (bytes). The queueing delay it
 * allows is limit / path rate: pick about bitrate x the latency to tolerate
 * (20 Mbit/s x 200 ms = 500 KB). */
void kwwt_set_uni_limit(const kwwt_server *server, size_t bytes);

/* Sends one record as a datagram. Unreliable; QUIC sends datagrams ahead
 * of stream data in each packet, and drops the oldest queued one past 64
 * KiB queued (still under the congestion window, shared with streams).
 * Returns 0, -ENOENT, -EMSGSIZE (larger than kwwt_max_datagram),
 * -EOPNOTSUPP (peer takes no datagrams), -ENOTCONN. */
int kwwt_send_datagram(const kwwt_server *server, uint64_t session, const uint8_t *data,
                       size_t n);

/* The largest datagram kwwt_send_datagram takes now (it follows the path
 * MTU; ~1200 at first). 0 if no such session. */
size_t kwwt_max_datagram(const kwwt_server *server, uint64_t session);

/* Writes bytes on the session's bidirectional stream (ordered, reliable).
 * Copies and queues. Returns 0, -ENOENT, -EAGAIN (more than 1 MiB queued),
 * -ENOTCONN. */
int kwwt_send_stream(const kwwt_server *server, uint64_t session, const uint8_t *data,
                     size_t n);

/* Closes a session; on_closed (LOCAL) follows on a library thread. */
void kwwt_close_session(const kwwt_server *server, uint64_t session);

/* 0 and *out filled, or -ENOENT. */
int kwwt_get_stats(const kwwt_server *server, uint64_t session, kwwt_stats *out);

#ifdef __cplusplus
}
#endif

#endif
