// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Window outlines (DISPLAY.md, Window outlines): a window captured alone
// (ScreenCaptureKit, no shadow) and its alpha measured. A rectangle with
// rounded corners gives its radius; any other outline (a popover's arrow,
// Simulator's device-shaped window, a HUD) an alpha mask as a PNG. The tab
// clips the window to it, so the display's black around it never shows.
// `measure` is async (the capture); the rest pure.
import CoreGraphics
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

enum Outline: Equatable {
    case radius(Double) // points
    case mask(Data) // PNG, the window's size in pixels
}

enum Outlines {
    /// Window `id` captured alone at `scale`, its outline; nil when it is
    /// gone, not capturable, or transparent at its centre.
    static func measure(_ id: CGWindowID, scale: Int) async -> Outline? {
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
              let w = content.windows.first(where: { $0.windowID == id }), w.frame.width >= 2, w.frame.height >= 2 else { return nil }
        let cfg = SCStreamConfiguration()
        cfg.width = Int(w.frame.width) * scale
        cfg.height = Int(w.frame.height) * scale
        cfg.showsCursor = false
        cfg.ignoreShadowsSingleWindow = true
        cfg.shouldBeOpaque = false
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        guard let img = try? await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: w), configuration: cfg) else { return nil }
        return outline(img, scale: Double(scale))
    }

    /// The outline of a window's picture (its alpha).
    static func outline(_ img: CGImage, scale: Double) -> Outline? {
        let w = img.width, h = img.height
        guard w >= 2, h >= 2, let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w,
                                                   space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue),
              let data = ctx.data else { return nil }
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
        // Row 0 is the top (the context's origin is its bottom-left; draw flips).
        let a = data.bindMemory(to: UInt8.self, capacity: w * h)
        // Translucent material (a sidebar's vibrancy) is the window's, not a
        // hole; a faint shadow drawn inside the window is not the window.
        let solid = { (x: Int, y: Int) -> Bool in a[y * w + x] >= 64 }
        guard solid(w / 2, h / 2) else { return nil }
        // Each corner's first solid pixel on its diagonal: d = r (1 - 1/sqrt 2).
        let n = min(w, h) / 2
        func diag(_ cx: Int, _ cy: Int, _ dx: Int, _ dy: Int) -> Int? {
            for i in 0..<n where solid(cx + dx * i, cy + dy * i) { return i }
            return nil
        }
        if let d0 = diag(0, 0, 1, 1), let d1 = diag(w - 1, 0, -1, 1), let d2 = diag(0, h - 1, 1, -1), let d3 = diag(w - 1, h - 1, -1, -1) {
            let ds = [d0, d1, d2, d3].map(Double.init), r = ds.reduce(0, +) / 4 / (1 - 0.5.squareRoot())
            let ri = Int(r.rounded())
            // A rounded rectangle: the corners alike, every edge solid past them,
            // and clear just outside each arc.
            let edges = [(w / 2, 0), (w / 2, h - 1), (0, h / 2), (w - 1, h / 2), (min(w - 1, ri + 1), 0), (0, min(h - 1, ri + 1))]
            let clear = ri < 4 || [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)].allSatisfy { !solid($0.0, $0.1) }
            if ds.max()! - ds.min()! <= 1.5, edges.allSatisfy({ solid($0.0, $0.1) }), clear {
                return .radius(ri < 2 ? 0 : r / scale)
            }
        }
        return mask(a, w, h).map { .mask($0) }
    }

    /// The alpha as a PNG mask: below 24 clear (a shadow the app draws inside
    /// its window, as Simulator's device does), from 128 opaque (translucent
    /// material is the window's), a ramp between (antialiased edges).
    private static func mask(_ a: UnsafeMutablePointer<UInt8>, _ w: Int, _ h: Int) -> Data? {
        var px = [UInt8](repeating: 0, count: w * h * 4)
        for i in 0..<(w * h) {
            let v = Int(a[i])
            px[i * 4 + 3] = v < 24 ? 0 : v >= 128 ? 255 : UInt8((v - 24) * 255 / 104)
        }
        let out = NSMutableData()
        guard let provider = CGDataProvider(data: Data(px) as CFData),
              let img = CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue), provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent),
              let dest = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, img, nil)
        return CGImageDestinationFinalize(dest) ? out as Data : nil
    }
}
