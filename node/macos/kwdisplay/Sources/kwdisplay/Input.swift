// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// INPUT (DISPLAY.md, Input) as CGEvents, delivered as `Input.pointer` says:
// `.pid` posts them to one process (CGEventPostToPid): the Mac's own cursor
// does not move and no other app sees them, but an app that reads the real
// input (Simulator's device takes touches only so) ignores them; `.hid`
// posts them as the Mac's own input (the HID event tap): every app sees real
// input, and the Mac's one pointer follows, so one session drives it at a
// time (a node Mac: install.sh's choice). Pointer events go to the owner of the window under the point,
// in global coordinates of the session's display, with the window's id in
// the fields AppKit takes the event's window from; keys and text go to the
// session's focused app. An app not frontmost is made so first (AppKit
// drops much of what reaches an inactive app). Events come from a private
// event source, so the Mac's own modifier state stays its own.
// Runs on the session's queue.
import AppKit

final class Input {
    struct Target { let pid: pid_t; let window: CGWindowID }
    enum Pointer: String { case pid, hid }
    /// How events reach apps (main.swift: --pointer, KWDISPLAY_POINTER).
    nonisolated(unsafe) static var pointer: Pointer = .pid

    private func deliver(_ e: CGEvent, _ pid: pid_t) {
        if Self.pointer == .hid { e.post(tap: .cghidEventTap) } else { e.postToPid(pid) }
    }

    private let src = CGEventSource(stateID: .privateState)
    private var buttons: UInt8 = 0
    private var modifiers: UInt16 = 0
    private var clicks: [Int64] = [1, 1, 1]
    private var momentum = false
    private var lastPoint = CGPoint.zero
    private var lastTarget: Target?
    /// The display's origin (global points).
    var origin: () -> CGPoint = { .zero }
    /// The window under a display point and its owner.
    var hit: (CGPoint) -> Target? = { _ in nil }
    /// The app keys go to.
    var focus: () -> pid_t? = { nil }
    /// A button went down on this app's window: it is the session's focused app now.
    var onFocus: ((pid_t) -> Void)?
    /// Something changed on screen, likely (windows to poll).
    var onStir: (() -> Void)?

    func handle(_ payload: Data) {
        var r = Reader(payload)
        do {
            while r.remaining > 0 {
                switch try r.u8() {
                case 1: move(try point(&r), buttons: try r.u8())
                case 2:
                    let b = try r.u8(), down = try r.u8() != 0, n = try r.u8()
                    button(Int(b), down: down, clicks: Int64(max(1, n)), at: try point(&r))
                case 3:
                    let dx = try r.f32(), dy = try r.f32(), phase = try r.u8()
                    scroll(dx: Double(dx), dy: Double(dy), phase: phase, at: try point(&r))
                case 4:
                    let usage = try r.u16(), down = try r.u8() != 0, mods = try r.u16()
                    key(usage, down: down, modifiers: mods)
                case 5:
                    let n = Int(try r.u16())
                    text(String(decoding: try r.take(n), as: UTF8.self))
                case 6:
                    let type = try r.u8(), phase = try r.u8(), amount = try r.f32()
                    gesture(type, phase: phase, amount: Double(amount), at: try point(&r))
                case 7: setModifiers(try r.u16())
                default: return // an unknown kind: its length is unknown, the rest is lost
                }
            }
        } catch {}
    }

    private func point(_ r: inout Reader) throws -> CGPoint {
        let x = try r.f32(), y = try r.f32()
        return CGPoint(x: Double(x), y: Double(y))
    }

    private func global(_ p: CGPoint) -> CGPoint { let o = origin(); return CGPoint(x: o.x + p.x, y: o.y + p.y) }

    private var flags: CGEventFlags {
        var f: CGEventFlags = []
        if modifiers & 1 != 0 { f.insert(.maskShift) }
        if modifiers & 2 != 0 { f.insert(.maskControl) }
        if modifiers & 4 != 0 { f.insert(.maskAlternate) }
        if modifiers & 8 != 0 { f.insert(.maskCommand) }
        if modifiers & 16 != 0 { f.insert(.maskAlphaShift) }
        if modifiers & 32 != 0 { f.insert(.maskSecondaryFn) }
        return f
    }

    private func post(_ e: CGEvent, to t: Target) {
        // AppKit takes the event's window from these; without them it hit-tests the real cursor.
        e.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(t.window))
        e.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(t.window))
        e.flags = flags
        deliver(e, t.pid)
    }

    private func move(_ p: CGPoint, buttons b: UInt8) {
        lastPoint = p
        // A drag stays with the window it started on.
        guard let t = (b != 0 ? lastTarget : nil) ?? hit(p) else { return }
        let type: CGEventType, button: CGMouseButton
        if b & 1 != 0 { type = .leftMouseDragged; button = .left }
        else if b & 2 != 0 { type = .rightMouseDragged; button = .right }
        else if b & 4 != 0 { type = .otherMouseDragged; button = .center }
        else { type = .mouseMoved; button = .left }
        guard let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: global(p), mouseButton: button) else { return }
        post(e, to: t)
    }

    private func button(_ b: Int, down: Bool, clicks n: Int64, at p: CGPoint) {
        lastPoint = p
        guard let t = (down ? hit(p) : lastTarget) ?? hit(p) else { return }
        if down {
            lastTarget = t
            AX.activate(t.pid)
            onFocus?(t.pid)
            buttons |= 1 << UInt8(b)
        } else {
            buttons &= ~(1 << UInt8(b))
        }
        let (type, button): (CGEventType, CGMouseButton) = switch b {
        case 0: (down ? .leftMouseDown : .leftMouseUp, .left)
        case 1: (down ? .rightMouseDown : .rightMouseUp, .right)
        default: (down ? .otherMouseDown : .otherMouseUp, .center)
        }
        guard let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: global(p), mouseButton: button) else { return }
        e.setIntegerValueField(.mouseEventClickState, value: n)
        if b >= 2 { e.setIntegerValueField(.mouseEventButtonNumber, value: Int64(b)) }
        post(e, to: t)
        if !down { onStir?() }
    }

    /// Continuous (trackpad) scrolling in points, with its phases, so apps
    /// do their own momentum and rubber-banding. dx, dy as WheelEvent's:
    /// positive dy scrolls toward the end (CG's wheel axis is the opposite).
    private func scroll(dx: Double, dy: Double, phase: UInt8, at p: CGPoint) {
        guard let t = hit(p),
              let e = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2,
                              wheel1: Int32(-dy.rounded()), wheel2: Int32(-dx.rounded()), wheel3: 0) else { return }
        e.location = global(p)
        e.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        e.setDoubleValueField(.scrollWheelEventPointDeltaAxis1, value: -dy)
        e.setDoubleValueField(.scrollWheelEventPointDeltaAxis2, value: -dx)
        e.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: -dy / 10)
        e.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis2, value: -dx / 10)
        // NSEventPhase: began 1, changed 4, ended 8 (CG: kCGScrollPhase*); momentum: begin 1, continue 2, end 3.
        var sp: Int64 = 0, mp: Int64 = 0
        switch phase {
        case 1: sp = 1; momentum = false
        case 2: sp = 2
        case 3: sp = 4
        case 4: mp = momentum ? 2 : 1; momentum = true
        case 5: mp = 3; momentum = false
        default: break
        }
        e.setIntegerValueField(.scrollWheelEventScrollPhase, value: sp)
        e.setIntegerValueField(.scrollWheelEventMomentumPhase, value: mp)
        post(e, to: t)
        onStir?()
    }

    private func keyTarget() -> pid_t? {
        guard let pid = focus() else { return nil }
        AX.activate(pid)
        return pid
    }

    private func key(_ usage: UInt16, down: Bool, modifiers mods: UInt16) {
        modifiers = mods
        guard let code = Keymap.code(usage), let pid = keyTarget() else { return }
        if let bit = Keymap.modifierBit(code) {
            // A modifier key: flagsChanged, the flags already as they are after it.
            if down { modifiers |= bit } else { modifiers &= ~bit }
        }
        guard let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down) else { return }
        if Keymap.modifierBit(code) != nil { e.type = .flagsChanged }
        var f = flags
        if Keymap.isKeypad(code) || Keymap.isArrow(code) { f.insert(.maskNumericPad) }
        if Keymap.isFunction(code) { f.insert(.maskSecondaryFn) }
        e.flags = f
        deliver(e, pid)
    }

    private func setModifiers(_ mods: UInt16) {
        guard let pid = keyTarget() else { modifiers = mods; return }
        let pairs: [(UInt16, CGKeyCode)] = [(1, 0x38), (2, 0x3B), (4, 0x3A), (8, 0x37), (16, 0x39), (32, 0x3F)]
        for (bit, code) in pairs where (modifiers ^ mods) & bit != 0 {
            modifiers ^= bit
            guard let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: mods & bit != 0) else { continue }
            e.type = .flagsChanged
            e.flags = flags
            deliver(e, pid)
        }
    }

    /// Composed text, typed as is: the string rides on key events (20 UTF-16 units each, CG's limit).
    private func text(_ s: String) {
        guard let pid = keyTarget() else { return }
        let u = Array(s.utf16)
        var i = 0
        while i < u.count {
            var n = min(20, u.count - i)
            if n < u.count - i, UTF16.isLeadSurrogate(u[i + n - 1]) { n -= 1 }
            let chunk = Array(u[i..<i + n])
            for down in [true, false] {
                guard let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down) else { continue }
                chunk.withUnsafeBufferPointer { e.keyboardSetUnicodeString(stringLength: n, unicodeString: $0.baseAddress) }
                e.flags = []
                deliver(e, pid)
            }
            i += n
        }
    }

    /// Magnify and rotate as the trackpad's gesture events (type 29, NSEventTypeGesture
    /// with an IOHID zoom or rotation subtype; private fields 110 subtype, 113 magnification,
    /// 114 rotation, 132 phase), smart zoom as a two-finger double tap (subtype 22).
    private func gesture(_ type: UInt8, phase: UInt8, amount: Double, at p: CGPoint) {
        guard let t = hit(p), let e = CGEvent(source: src) else { return }
        e.type = CGEventType(rawValue: 29)!
        e.location = global(p)
        let hidType: Int64 = switch type { case 1: 8; case 2: 5; default: 22 }
        e.setIntegerValueField(CGEventField(rawValue: 110)!, value: hidType)
        if type == 1 { e.setDoubleValueField(CGEventField(rawValue: 113)!, value: amount) }
        if type == 2 { e.setDoubleValueField(CGEventField(rawValue: 114)!, value: amount) }
        // IOHIDEventPhaseBits: began 1, changed 2, ended 4, cancelled 8.
        let ph: Int64 = switch phase { case 1: 1; case 3: 4; case 4: 8; default: 2 }
        e.setIntegerValueField(CGEventField(rawValue: 132)!, value: ph)
        post(e, to: t)
    }
}

/// USB HID keyboard usages (page 0x07) to macOS virtual key codes
/// (HIToolbox's kVK_*), positionally: ANSI and ISO keyboards, JIS's extra keys.
enum Keymap {
    private static let table: [UInt16: CGKeyCode] = {
        var m: [UInt16: CGKeyCode] = [:]
        // a..z
        let letters: [CGKeyCode] = [0x00, 0x0B, 0x08, 0x02, 0x0E, 0x03, 0x05, 0x04, 0x22, 0x26, 0x28, 0x25, 0x2E,
                                    0x2D, 0x1F, 0x23, 0x0C, 0x0F, 0x01, 0x11, 0x20, 0x09, 0x0D, 0x07, 0x10, 0x06]
        for (i, c) in letters.enumerated() { m[0x04 + UInt16(i)] = c }
        // 1..9, 0
        let digits: [CGKeyCode] = [0x12, 0x13, 0x14, 0x15, 0x17, 0x16, 0x1A, 0x1C, 0x19, 0x1D]
        for (i, c) in digits.enumerated() { m[0x1E + UInt16(i)] = c }
        let rest: [(UInt16, CGKeyCode)] = [
            (0x28, 0x24), (0x29, 0x35), (0x2A, 0x33), (0x2B, 0x30), (0x2C, 0x31), (0x2D, 0x1B), (0x2E, 0x18),
            (0x2F, 0x21), (0x30, 0x1E), (0x31, 0x2A), (0x32, 0x2A), (0x33, 0x29), (0x34, 0x27), (0x35, 0x32),
            (0x36, 0x2B), (0x37, 0x2F), (0x38, 0x2C), (0x39, 0x39),
            // F1..F12
            (0x3A, 0x7A), (0x3B, 0x78), (0x3C, 0x63), (0x3D, 0x76), (0x3E, 0x60), (0x3F, 0x61), (0x40, 0x62),
            (0x41, 0x64), (0x42, 0x65), (0x43, 0x6D), (0x44, 0x67), (0x45, 0x6F),
            // PrintScreen, ScrollLock, Pause as F13..F15 (Apple keyboards' places); Insert as Help
            (0x46, 0x69), (0x47, 0x6B), (0x48, 0x71), (0x49, 0x72),
            (0x4A, 0x73), (0x4B, 0x74), (0x4C, 0x75), (0x4D, 0x77), (0x4E, 0x79),
            (0x4F, 0x7C), (0x50, 0x7B), (0x51, 0x7D), (0x52, 0x7E),
            // keypad: NumLock is Clear
            (0x53, 0x47), (0x54, 0x4B), (0x55, 0x43), (0x56, 0x4E), (0x57, 0x45), (0x58, 0x4C),
            (0x59, 0x53), (0x5A, 0x54), (0x5B, 0x55), (0x5C, 0x56), (0x5D, 0x57), (0x5E, 0x58),
            (0x5F, 0x59), (0x60, 0x5B), (0x61, 0x5C), (0x62, 0x52), (0x63, 0x41),
            // ISO's key left of Z; Application (menu) key; keypad =
            (0x64, 0x0A), (0x65, 0x6E), (0x67, 0x51),
            // F13..F20
            (0x68, 0x69), (0x69, 0x6B), (0x6A, 0x71), (0x6B, 0x6A), (0x6C, 0x40), (0x6D, 0x4F), (0x6E, 0x50), (0x6F, 0x5A),
            // Help, mute, volume up, volume down (key codes only: the system's volume ignores a posted event)
            (0x75, 0x72), (0x7F, 0x4A), (0x80, 0x48), (0x81, 0x49),
            // JIS: keypad comma, underscore (International1), yen (International3), kana (LANG1), eisu (LANG2)
            (0x85, 0x5F), (0x87, 0x5E), (0x89, 0x5D), (0x90, 0x68), (0x91, 0x66),
            // modifiers
            (0xE0, 0x3B), (0xE1, 0x38), (0xE2, 0x3A), (0xE3, 0x37), (0xE4, 0x3E), (0xE5, 0x3C), (0xE6, 0x3D), (0xE7, 0x36),
        ]
        for (u, c) in rest { m[u] = c }
        return m
    }()

    static func code(_ usage: UInt16) -> CGKeyCode? { table[usage] }

    /// DISPLAY.md's modifier bit of a modifier key's code.
    static func modifierBit(_ c: CGKeyCode) -> UInt16? {
        switch c {
        case 0x38, 0x3C: 1
        case 0x3B, 0x3E: 2
        case 0x3A, 0x3D: 4
        case 0x37, 0x36: 8
        case 0x39: 16
        case 0x3F: 32
        default: nil
        }
    }

    static func isArrow(_ c: CGKeyCode) -> Bool { (0x7B...0x7E).contains(c) }
    static func isKeypad(_ c: CGKeyCode) -> Bool { [0x41, 0x43, 0x45, 0x47, 0x4B, 0x4C, 0x4E, 0x51, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5B, 0x5C].contains(c) }
    /// F-keys and the navigation block: the hardware sets fn's flag on them.
    static func isFunction(_ c: CGKeyCode) -> Bool {
        [0x7A, 0x78, 0x63, 0x76, 0x60, 0x61, 0x62, 0x64, 0x65, 0x6D, 0x67, 0x6F, 0x69, 0x6B, 0x71, 0x6A, 0x40, 0x4F, 0x50, 0x5A,
         0x72, 0x73, 0x74, 0x75, 0x77, 0x79, 0x7B, 0x7C, 0x7D, 0x7E].contains(c)
    }
}
