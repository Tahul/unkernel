// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The seam between a session and the transports its records travel on.
//
// A Session writes every record to a RecordSink with its class. `control`
// is the DISPLAY stream (Connection), which owns the session; `media`, when
// set, takes the classes DISPLAY.md's WebTransport section moves off the
// stream (VIDEO_FRAME, TILE, AUDIO) and the session falls back to `control`
// when it is nil or refuses. Incoming records, from any transport, go to
// `Session.receive(_:_:)` (thread-safe: it hops to the session's queue).
//
// A WebTransport sink (node/macos/kwwt) maps the classes as DISPLAY.md says:
// .video and .tile each on a unidirectional stream of its own, .audio as a
// datagram; it returns false from `send` when its queue is full (kwwt's
// -EAGAIN), and the session then drops that record: a skipped video frame
// makes the encoder's next frame a key frame, a skipped tile stays due.
import Foundation

enum RecordClass {
    /// Ordered, never dropped: everything but the three below.
    case control
    /// Stream `stream`'s VIDEO_FRAME (or its VIDEO_CONFIG, which is control).
    case video(stream: UInt32, key: Bool)
    case tile
    case audio
}

protocol RecordSink: AnyObject {
    /// Queues one whole record (`record(_:_:)`); false: not taken (closed or full).
    @discardableResult func send(_ record: Data, _ cls: RecordClass) -> Bool
    /// Bytes taken and not yet written: the session skips video and tiles while it is high.
    var backlog: Int { get }
    /// Ends the transport (the session is gone or another stream took it over).
    func close()
}
