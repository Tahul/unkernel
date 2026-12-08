// swift-tools-version: 6.0
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

// `import KWWT` (swift/KWWebTransport.swift) over the C library in
// lib/CKWWT.xcframework, which ./build.sh makes (gitignored: run it first).
import PackageDescription

let package = Package(
    name: "kwwt",
    platforms: [.macOS(.v15)],
    products: [.library(name: "KWWT", targets: ["KWWT"])],
    targets: [
        .binaryTarget(name: "CKWWT", path: "lib/CKWWT.xcframework"),
        .target(name: "KWWT", dependencies: ["CKWWT"], path: "swift"),
    ]
)
