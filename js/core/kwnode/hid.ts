// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// KeyboardEvent.code to USB HID usages (keyboard page 0x07, HID Usage
// Tables 1.5, section 10), for DISPLAY's key events (node/DISPLAY.md,
// Input): the physical key, whatever the layout, as the Mac's keyboard
// would send it. Pure.

const NAMED: Record<string, number> = {
	Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e, BracketLeft: 0x2f,
	BracketRight: 0x30, Backslash: 0x31, IntlHash: 0x32, Semicolon: 0x33, Quote: 0x34, Backquote: 0x35, Comma: 0x36,
	Period: 0x37, Slash: 0x38, CapsLock: 0x39, PrintScreen: 0x46, ScrollLock: 0x47, Pause: 0x48, Insert: 0x49, Home: 0x4a,
	PageUp: 0x4b, Delete: 0x4c, End: 0x4d, PageDown: 0x4e, ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52,
	NumLock: 0x53, NumpadClear: 0x53, NumpadDivide: 0x54, NumpadMultiply: 0x55, NumpadSubtract: 0x56, NumpadAdd: 0x57,
	NumpadEnter: 0x58, NumpadDecimal: 0x63, IntlBackslash: 0x64, ContextMenu: 0x65, Power: 0x66, NumpadEqual: 0x67,
	Help: 0x75, Select: 0x77, Again: 0x79, Undo: 0x7a, Cut: 0x7b, Copy: 0x7c, Paste: 0x7d, Find: 0x7e,
	AudioVolumeMute: 0x7f, AudioVolumeUp: 0x80, AudioVolumeDown: 0x81, NumpadComma: 0x85, IntlRo: 0x87, KanaMode: 0x88,
	IntlYen: 0x89, Convert: 0x8a, NonConvert: 0x8b, Lang1: 0x90, Lang2: 0x91, Lang3: 0x92, Lang4: 0x93, Lang5: 0x94,
	NumpadParenLeft: 0xb6, NumpadParenRight: 0xb7, NumpadBackspace: 0xbb, NumpadMemoryStore: 0xd0, NumpadMemoryRecall: 0xd1,
	NumpadMemoryClear: 0xd2, NumpadMemoryAdd: 0xd3, NumpadMemorySubtract: 0xd4, NumpadClearEntry: 0xd9,
	ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3, ControlRight: 0xe4, ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7,
	// Older names (Firefox before 118: OSLeft, OSRight).
	OSLeft: 0xe3, OSRight: 0xe7, VolumeMute: 0x7f, VolumeUp: 0x80, VolumeDown: 0x81,
};

/** The HID usage of a key by its KeyboardEvent.code, or 0 for none. */
export function hidUsage(code: string): number {
	let m: RegExpMatchArray | null;
	if ((m = code.match(/^Key([A-Z])$/))) return 0x04 + m[1]!.charCodeAt(0) - 65;
	if ((m = code.match(/^Digit(\d)$/))) return m[1] === "0" ? 0x27 : 0x1e + Number(m[1]) - 1;
	if ((m = code.match(/^Numpad(\d)$/))) return m[1] === "0" ? 0x62 : 0x59 + Number(m[1]) - 1;
	if ((m = code.match(/^F(\d{1,2})$/))) {
		const n = Number(m[1]);
		if (n >= 1 && n <= 12) return 0x3a + n - 1;
		if (n >= 13 && n <= 24) return 0x68 + n - 13;
		return 0;
	}
	return NAMED[code] ?? 0;
}

/** The modifier keys (their codes), which DISPLAY sends as `modifiers` events. */
export const MODIFIER_CODES: ReadonlySet<string> = new Set(["ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight", "AltLeft", "AltRight", "MetaLeft", "MetaRight", "OSLeft", "OSRight", "CapsLock"]);
