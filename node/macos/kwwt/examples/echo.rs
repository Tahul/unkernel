// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

//! Test server for kwwt through its C ABI (test/check.mjs drives it).
//!
//! echo [--port N] [--rate R] [--size B] [--seconds S] [--dgram-rate D]
//!
//! Prints `{"port":..,"hash":".."}` on stdout, then accepts sessions whose
//! token is "test" and, per session, for S seconds: R uni-stream records/s
//! of B bytes (type 0x43: u32 seq, f64 sent ms, padding) and D datagrams/s
//! (type 0x4b: u32 seq, f64 sent ms, padding to 200 bytes). It echoes every
//! bidirectional-stream record and every datagram back, logs the one-way
//! latency of the tab's datagrams (type 0x06: u32 seq, f64 sent ms; the
//! same machine's wall clock) and a summary line per session on stderr.

use kwwt::*;
use std::ffi::{CStr, CString, c_void};
use std::sync::atomic::{AtomicPtr, Ordering::SeqCst};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static SERVER: AtomicPtr<kwwt_server> = AtomicPtr::new(std::ptr::null_mut());
static ONE_WAY: Mutex<Vec<f64>> = Mutex::new(Vec::new());

struct Opts {
    rate: u32,
    size: usize,
    seconds: f64,
    dgram_rate: u32,
}
static mut OPTS: Opts = Opts { rate: 120, size: 100_000, seconds: 5.0, dgram_rate: 100 };

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs_f64() * 1000.0
}

fn record(ty: u8, seq: u32, size: usize) -> Vec<u8> {
    let size = size.max(17);
    let mut r = Vec::with_capacity(size);
    r.extend_from_slice(&((size - 4) as u32).to_le_bytes());
    r.push(ty);
    r.extend_from_slice(&seq.to_le_bytes());
    r.extend_from_slice(&now_ms().to_le_bytes());
    r.resize(size, 0xa5);
    r
}

fn pct(v: &mut [f64], p: f64) -> f64 {
    if v.is_empty() {
        return f64::NAN;
    }
    v.sort_by(|a, b| a.total_cmp(b));
    v[((v.len() - 1) as f64 * p).round() as usize]
}

/// Paces `f` at `rate` per second for `seconds`, on deadlines (no drift).
fn paced(rate: u32, seconds: f64, mut f: impl FnMut(u32) -> bool) {
    if rate == 0 {
        return;
    }
    let start = Instant::now();
    let period = Duration::from_secs_f64(1.0 / rate as f64);
    let count = (rate as f64 * seconds) as u32;
    for i in 0..count {
        let due = start + period * i;
        if let Some(d) = due.checked_duration_since(Instant::now()) {
            std::thread::sleep(d);
        }
        if !f(i) {
            return;
        }
    }
}

fn send_loop(id: u64) {
    let o = unsafe { &*std::ptr::addr_of!(OPTS) };
    let (rate, size, seconds, dgram_rate) = (o.rate, o.size, o.seconds, o.dgram_rate);
    let dgrams = std::thread::spawn(move || {
        let mut too_big = 0;
        paced(dgram_rate, seconds, |i| {
            let srv = SERVER.load(SeqCst);
            let r = record(0x4b, i, 200);
            match unsafe { kwwt_send_datagram(srv, id, r.as_ptr(), r.len()) } {
                0 => true,
                -2 | -57 => false,
                _ => {
                    too_big += 1;
                    true
                }
            }
        });
        too_big
    });
    let (mut sent, mut again) = (0u32, 0u32);
    paced(rate, seconds, |i| {
        let srv = SERVER.load(SeqCst);
        let r = record(0x43, i, size);
        match unsafe { kwwt_send_uni(srv, id, r.as_ptr(), r.len(), 0) } {
            0 => sent += 1,
            -35 => again += 1,
            _ => return false,
        }
        true
    });
    let dgram_errors = dgrams.join().unwrap();
    // Let the last records be acknowledged before reading the counters.
    std::thread::sleep(Duration::from_millis(500));
    let mut st = kwwt_stats::default();
    unsafe { kwwt_get_stats(SERVER.load(SeqCst), id, &mut st) };
    let mut ow = std::mem::take(&mut *ONE_WAY.lock().unwrap());
    eprintln!(
        "session {id}: uni sent {sent} eagain {again}, datagram errors {dgram_errors}; rtt {:.2} ms (min {:.2}), cwnd {}, \
         tx {} B, rx {} B, packets {} lost {}, congestion events {}, mtu {}, max datagram {}, pending uni {}; \
         tab datagrams {} one-way median {:.2} ms p95 {:.2} ms",
        st.rtt_us as f64 / 1000.0,
        st.min_rtt_us as f64 / 1000.0,
        st.cwnd,
        st.bytes_sent,
        st.bytes_received,
        st.packets_sent,
        st.packets_lost,
        st.congestion_events,
        st.mtu,
        st.max_datagram,
        st.pending_uni,
        ow.len(),
        pct(&mut ow, 0.5),
        pct(&mut ow, 0.95),
    );
}

unsafe extern "C" fn on_session(_: *mut c_void, id: u64, token: *const u8, n: usize) -> bool {
    let ok = unsafe { std::slice::from_raw_parts(token, n) } == b"test";
    eprintln!("session {id}: {}", if ok { "accepted" } else { "refused (bad token)" });
    if ok {
        std::thread::spawn(move || send_loop(id));
    }
    ok
}

unsafe extern "C" fn on_stream_data(_: *mut c_void, id: u64, data: *const u8, n: usize) {
    unsafe { kwwt_send_stream(SERVER.load(SeqCst), id, data, n) };
}

unsafe extern "C" fn on_datagram(_: *mut c_void, id: u64, data: *const u8, n: usize) {
    let d = unsafe { std::slice::from_raw_parts(data, n) };
    if n >= 17 && d[4] == 0x06 {
        let sent = f64::from_le_bytes(d[9..17].try_into().unwrap());
        ONE_WAY.lock().unwrap().push(now_ms() - sent);
    }
    unsafe { kwwt_send_datagram(SERVER.load(SeqCst), id, data, n) };
}

unsafe extern "C" fn on_closed(_: *mut c_void, id: u64, reason: i32) {
    eprintln!("session {id}: closed ({reason})");
}

fn main() {
    let mut port = 0u16;
    let mut args = std::env::args().skip(1);
    let o = unsafe { &mut *std::ptr::addr_of_mut!(OPTS) };
    while let Some(a) = args.next() {
        let v = args.next().unwrap_or_else(|| panic!("{a} needs a value"));
        match a.as_str() {
            "--port" => port = v.parse().unwrap(),
            "--rate" => o.rate = v.parse().unwrap(),
            "--size" => o.size = v.parse().unwrap(),
            "--seconds" => o.seconds = v.parse().unwrap(),
            "--dgram-rate" => o.dgram_rate = v.parse().unwrap(),
            _ => panic!("unknown option {a}"),
        }
    }
    let cb = kwwt_callbacks {
        on_session: Some(on_session),
        on_stream_data: Some(on_stream_data),
        on_datagram: Some(on_datagram),
        on_closed: Some(on_closed),
    };
    let path = CString::new("/kwdisplay").unwrap();
    let mut hash = [0 as std::ffi::c_char; 64];
    let srv = unsafe { kwwt_server_start(port, path.as_ptr(), cb, std::ptr::null_mut(), hash.as_mut_ptr()) };
    if srv.is_null() {
        eprintln!("kwwt_server_start: {}", unsafe { CStr::from_ptr(kwwt_last_error()) }.to_string_lossy());
        std::process::exit(1);
    }
    SERVER.store(srv, SeqCst);
    let hash = unsafe { CStr::from_ptr(hash.as_ptr()) }.to_string_lossy();
    println!("{{\"port\":{},\"hash\":\"{hash}\"}}", unsafe { kwwt_server_port(srv) });
    // Runs until stdin closes (the test's pipe), then stops cleanly.
    let _ = std::io::Read::read_to_end(&mut std::io::stdin(), &mut Vec::new());
    unsafe { kwwt_server_stop(srv) };
}
