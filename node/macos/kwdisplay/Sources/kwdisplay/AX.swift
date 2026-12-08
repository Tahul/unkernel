// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Accessibility helpers: an app's windows with their window server ids,
// geometry, and the operations WINDOW_OP needs. Every call is a round trip
// to the app, so a hung app costs up to the messaging timeout (0.3 s, not
// AX's default 6): callers run on a session queue, never the main thread.
import AppKit
import ApplicationServices
import CPrivate

enum AX {
    struct Window {
        let id: CGWindowID
        let element: AXUIElement
        let role: String
        let subrole: String
        let modal: Bool
        /// The window a sheet or popover hangs from.
        let parent: CGWindowID?
    }

    static func app(_ pid: pid_t) -> AXUIElement {
        let e = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(e, 0.3)
        return e
    }

    static func attr<T>(_ e: AXUIElement, _ name: String) -> T? {
        var v: CFTypeRef?
        guard AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success else { return nil }
        return v as? T
    }

    static func windowID(_ e: AXUIElement) -> CGWindowID? {
        var id: CGWindowID = 0
        return _AXUIElementGetWindow(e, &id) == .success && id != 0 ? id : nil
    }

    /// The app's windows, with the sheets and popovers hanging from them.
    static func windows(_ pid: pid_t) -> [Window] {
        let a = app(pid)
        guard let ws: [AXUIElement] = attr(a, kAXWindowsAttribute) else { return [] }
        var out: [Window] = []
        for w in ws {
            guard let id = windowID(w) else { continue }
            out.append(describe(w, id: id, parent: nil))
            if let kids: [AXUIElement] = attr(w, kAXChildrenAttribute) {
                for k in kids {
                    let role: String = attr(k, kAXRoleAttribute) ?? ""
                    guard role == "AXSheet" || role == "AXPopover", let kid = windowID(k), kid != id else { continue }
                    out.append(describe(k, id: kid, parent: id))
                }
            }
        }
        return out
    }

    private static func describe(_ e: AXUIElement, id: CGWindowID, parent: CGWindowID?) -> Window {
        Window(id: id, element: e, role: attr(e, kAXRoleAttribute) ?? "", subrole: attr(e, kAXSubroleAttribute) ?? "",
               modal: attr(e, kAXModalAttribute) ?? false, parent: parent)
    }

    static func focusedWindow(_ pid: pid_t) -> CGWindowID? {
        guard let w: AXUIElement = attr(app(pid), kAXFocusedWindowAttribute) else { return nil }
        return windowID(w)
    }

    static func frame(_ e: AXUIElement) -> CGRect? {
        guard let p: AXValue = attr(e, kAXPositionAttribute), let s: AXValue = attr(e, kAXSizeAttribute) else { return nil }
        var pt = CGPoint.zero, sz = CGSize.zero
        AXValueGetValue(p, .cgPoint, &pt)
        AXValueGetValue(s, .cgSize, &sz)
        return CGRect(origin: pt, size: sz)
    }

    @discardableResult
    static func setPosition(_ e: AXUIElement, _ p: CGPoint) -> Bool {
        var p = p
        return AXUIElementSetAttributeValue(e, kAXPositionAttribute as CFString, AXValueCreate(.cgPoint, &p)!) == .success
    }

    @discardableResult
    static func setSize(_ e: AXUIElement, _ s: CGSize) -> Bool {
        var s = s
        return AXUIElementSetAttributeValue(e, kAXSizeAttribute as CFString, AXValueCreate(.cgSize, &s)!) == .success
    }

    static func set(_ e: AXUIElement, _ name: String, _ v: Bool) {
        AXUIElementSetAttributeValue(e, name as CFString, v as CFBoolean)
    }

    static func press(_ e: AXUIElement, button: String) -> Bool {
        guard let b: AXUIElement = attr(e, button) else { return false }
        return AXUIElementPerformAction(b, kAXPressAction as CFString) == .success
    }

    /// Makes the app frontmost (AX works from a background agent where
    /// NSRunningApplication.activate is refused by cooperative activation),
    /// and waits until it is, up to `wait` seconds.
    static func activate(_ pid: pid_t, wait: Double = 0.1) {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return }
        set(app(pid), kAXFrontmostAttribute, true)
        NSRunningApplication(processIdentifier: pid)?.activate()
        let end = monoMs() + wait * 1000
        while monoMs() < end {
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return }
            usleep(5000)
        }
    }
}
