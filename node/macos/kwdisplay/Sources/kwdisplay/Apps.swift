// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// APPS: the applications in /Applications, /System/Applications and
// ~/Applications (and their Utilities), each with a 128x128-pixel PNG icon
// (64 points at 2x). Icons are drawn once per bundle path and modification
// date and kept; `list` runs on the caller's queue (a session's).
import AppKit

enum AppCatalog {
    private static let lock = NSLock()
    private static var icons: [String: (Date, String)] = [:]

    static func list() -> [[String: Any]] {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        var dirs = ["/Applications", "/System/Applications", "\(home)/Applications"]
        dirs += dirs.map { "\($0)/Utilities" }
        let running = Set(NSWorkspace.shared.runningApplications.compactMap(\.bundleIdentifier))
        var seen = Set<String>()
        var out: [[String: Any]] = []
        for d in dirs {
            guard let names = try? fm.contentsOfDirectory(atPath: d) else { continue }
            for n in names.sorted() where n.hasSuffix(".app") {
                let path = "\(d)/\(n)"
                guard let b = Bundle(path: path), let id = b.bundleIdentifier, seen.insert(id).inserted else { continue }
                let name = (b.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
                    ?? (b.object(forInfoDictionaryKey: "CFBundleName") as? String) ?? String(n.dropLast(4))
                out.append(["name": name, "bundle": id, "path": path, "icon": icon(path), "running": running.contains(id)])
            }
        }
        return out
    }

    static func icon(_ path: String) -> String {
        let mtime = (try? FileManager.default.attributesOfItem(atPath: path)[.modificationDate] as? Date) ?? Date.distantPast
        lock.lock()
        if let (m, s) = icons[path], m == mtime { lock.unlock(); return s }
        lock.unlock()
        let s = png(NSWorkspace.shared.icon(forFile: path), px: 128)?.base64EncodedString() ?? ""
        lock.lock(); icons[path] = (mtime, s); lock.unlock()
        return s
    }

    static func png(_ img: NSImage, px: Int) -> Data? {
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
                                         hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        rep.size = NSSize(width: px / 2, height: px / 2)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        img.draw(in: NSRect(x: 0, y: 0, width: px / 2, height: px / 2), from: .zero, operation: .copy, fraction: 1)
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .png, properties: [:])
    }

    /// `app` as LAUNCH names it: a bundle id or an .app path.
    static func url(_ app: String) -> URL? {
        if app.hasSuffix(".app") || app.hasPrefix("/") {
            return FileManager.default.fileExists(atPath: app) ? URL(fileURLWithPath: app) : nil
        }
        return NSWorkspace.shared.urlForApplication(withBundleIdentifier: app)
    }
}
