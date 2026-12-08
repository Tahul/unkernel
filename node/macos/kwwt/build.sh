#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#
# Builds kwwt for kwdisplay: lib/libkwwt.a and lib/CKWWT.xcframework (the
# library, include/kwwt.h and the CKWWT module map, which SwiftPM links as a
# binary target; Package.swift), plus examples/echo for test/check.mjs.

set -eu
cd "$(dirname "$0")"

TARGET=aarch64-apple-darwin
export MACOSX_DEPLOYMENT_TARGET=15.0

# The staticlib alone: cargo skips LTO when the rlib (for the example) is
# built in the same invocation, which leaves every crate whole (~48 MB).
cargo rustc --release --target "$TARGET" --lib --crate-type staticlib
mkdir -p lib
cp "target/$TARGET/release/libkwwt.a" lib/libkwwt.a
strip -S lib/libkwwt.a

cargo build --release --target "$TARGET" --example echo

headers=target/xcframework-headers
rm -rf "$headers" lib/CKWWT.xcframework
mkdir -p "$headers"
cp include/kwwt.h include/module.modulemap "$headers/"
xcodebuild -create-xcframework -library lib/libkwwt.a -headers "$headers" \
	-output lib/CKWWT.xcframework >/dev/null

ls -l lib/libkwwt.a
echo "lib/CKWWT.xcframework"
