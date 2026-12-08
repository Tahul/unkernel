// swift-tools-version:6.0
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwdisplay: a macOS node's display helper (node/DISPLAY.md). build.sh wraps
// the release binary in kwdisplay.app, the bundle TCC grants belong to.
import PackageDescription

let package = Package(
    name: "kwdisplay",
    platforms: [.macOS(.v15)],
    // WebTransport (DISPLAY.md): node/macos/kwwt, its ./build.sh run first.
    dependencies: [.package(path: "../kwwt")],
    targets: [
        // Private CoreGraphics (CGVirtualDisplay) and HIServices
        // (_AXUIElementGetWindow) declarations: both link against the
        // system frameworks' exported symbols.
        .target(name: "CPrivate", path: "Sources/CPrivate"),
        .executableTarget(
            name: "kwdisplay",
            dependencies: ["CPrivate", .product(name: "KWWT", package: "kwwt")],
            path: "Sources/kwdisplay",
            // The SCK, VT and AX callbacks hop between our own serial
            // queues; Swift 6's checking adds annotations, not safety, here.
            swiftSettings: [.swiftLanguageMode(.v5)],
            linkerSettings: [
                .linkedFramework("AppKit"), .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("VideoToolbox"), .linkedFramework("CoreMedia"),
                .linkedFramework("AudioToolbox"), .linkedFramework("ApplicationServices"),
                .linkedFramework("CoreGraphics"), .linkedFramework("ImageIO"),
                .linkedFramework("UniformTypeIdentifiers"), .linkedFramework("Security"),
            ]
        ),
    ]
)
