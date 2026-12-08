// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>

//! kwwt: the WebTransport server kwdisplay carries a session's media and
//! input on (node/DISPLAY.md, "WebTransport"), behind the C ABI of
//! include/kwwt.h. README.md has the API, threading and back-pressure.
//!
//! Shape: one tokio runtime (two worker threads, named "kwwt") per server
//! runs the QUIC endpoint and, per session, five tasks: the bidirectional
//! stream's reader, the datagram reader, the uni-stream writer, the
//! bidirectional stream's writer and the closer. The send functions only
//! copy and enqueue (non-blocking); the writers do the I/O.
//!
//! Invariants:
//! - A session is in `Shared::sessions` from just before `on_session` until
//!   it closes; it is inserted, offered and (if refused) removed with no
//!   await in between, so a runtime shutdown never sees a half-offered one.
//! - Whoever removes a session from the map reports `on_closed`: so it is
//!   reported exactly once, by the closer task or by `kwwt_server_stop`.
//! - No callback runs after `kwwt_server_stop` returns (the runtime is shut
//!   down before it returns, and callbacks are synchronous within tasks).

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::{CStr, CString, c_char, c_void};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use tokio::runtime::Runtime;
use tokio::sync::{mpsc, oneshot};
use wtransport::endpoint::IncomingSession;
use wtransport::endpoint::endpoint_side::Server;
use wtransport::error::{ConnectionError, SendDatagramError};
use wtransport::{Connection, Endpoint, Identity, RecvStream, SendStream, ServerConfig, VarInt, quinn};

/// Default bytes `kwwt_send_uni` accepted on a session and the peer has not
/// yet acknowledged, past which it refuses (-EAGAIN): the queueing delay it
/// allows is this over the path's rate (40 ms at 400 Mbit/s, 0.8 s at 20).
/// kwwt_set_uni_limit changes it.
const UNI_LIMIT: usize = 2 << 20;
/// The same for `kwwt_send_stream` (until written into QUIC's buffer).
const STREAM_LIMIT: usize = 1 << 20;
/// A record on the bidirectional stream larger than this ends the session.
const MAX_RECORD: usize = 16 << 20;
/// The client has this long after the session opens to send its token.
const TOKEN_TIMEOUT: Duration = Duration::from_secs(10);
const KEEP_ALIVE: Duration = Duration::from_secs(2);
const IDLE_TIMEOUT: Duration = Duration::from_secs(10);
/// Outgoing datagrams QUIC buffers before dropping the oldest: audio that
/// waited longer than a few packets is worth less than the next one.
const DATAGRAM_SEND_BUFFER: usize = 64 << 10;

// Negative errno values (macOS <errno.h>; the only target).
const ENOENT: i32 = 2;
const EINVAL: i32 = 22;
const EAGAIN: i32 = 35;
const EMSGSIZE: i32 = 40;
const ENOTCONN: i32 = 57;
const EOPNOTSUPP: i32 = 102;

pub const KWWT_CLOSED_LOCAL: i32 = 0;
pub const KWWT_CLOSED_PEER: i32 = 1;
pub const KWWT_CLOSED_TIMEOUT: i32 = 2;
pub const KWWT_CLOSED_ERROR: i32 = 3;

#[repr(C)]
#[derive(Clone, Copy)]
#[allow(non_camel_case_types)]
pub struct kwwt_callbacks {
    pub on_session: Option<unsafe extern "C" fn(*mut c_void, u64, *const u8, usize) -> bool>,
    pub on_stream_data: Option<unsafe extern "C" fn(*mut c_void, u64, *const u8, usize)>,
    pub on_datagram: Option<unsafe extern "C" fn(*mut c_void, u64, *const u8, usize)>,
    pub on_closed: Option<unsafe extern "C" fn(*mut c_void, u64, i32)>,
}

#[repr(C)]
#[derive(Default)]
#[allow(non_camel_case_types)]
pub struct kwwt_stats {
    pub rtt_us: u64,
    pub min_rtt_us: u64,
    pub cwnd: u64,
    pub bytes_sent: u64,
    pub bytes_received: u64,
    pub packets_sent: u64,
    pub packets_lost: u64,
    pub bytes_lost: u64,
    pub congestion_events: u64,
    pub pending_uni: u64,
    pub pending_stream: u64,
    pub mtu: u32,
    pub max_datagram: u32,
}

/// The callbacks and their context; the C side promises they may be called
/// from any thread (include/kwwt.h).
struct Callbacks {
    cb: kwwt_callbacks,
    ctx: *mut c_void,
}
unsafe impl Send for Callbacks {}
unsafe impl Sync for Callbacks {}

impl Callbacks {
    fn session(&self, id: u64, token: &[u8]) -> bool {
        match self.cb.on_session {
            Some(f) => unsafe { f(self.ctx, id, token.as_ptr(), token.len()) },
            None => false,
        }
    }
    fn stream_data(&self, id: u64, data: &[u8]) {
        if let Some(f) = self.cb.on_stream_data {
            unsafe { f(self.ctx, id, data.as_ptr(), data.len()) }
        }
    }
    fn datagram(&self, id: u64, data: &[u8]) {
        if let Some(f) = self.cb.on_datagram {
            unsafe { f(self.ctx, id, data.as_ptr(), data.len()) }
        }
    }
    fn closed(&self, id: u64, reason: i32) {
        if let Some(f) = self.cb.on_closed {
            unsafe { f(self.ctx, id, reason) }
        }
    }
}

struct UniJob {
    data: Vec<u8>,
    priority: i32,
}

struct Session {
    conn: Connection,
    uni_tx: mpsc::UnboundedSender<UniJob>,
    stream_tx: mpsc::UnboundedSender<Vec<u8>>,
    pending_uni: AtomicUsize,
    pending_stream: AtomicUsize,
    local_close: AtomicBool,
}

struct Shared {
    cb: Callbacks,
    path: String,
    sessions: Mutex<HashMap<u64, Arc<Session>>>,
    next_id: AtomicU64,
    uni_limit: AtomicUsize,
}

impl Shared {
    fn get(&self, id: u64) -> Option<Arc<Session>> {
        self.sessions.lock().unwrap().get(&id).cloned()
    }
    fn take(&self, id: u64) -> Option<Arc<Session>> {
        self.sessions.lock().unwrap().remove(&id)
    }
}

#[allow(non_camel_case_types)]
pub struct kwwt_server {
    rt: Option<Runtime>,
    endpoint: Arc<Endpoint<Server>>,
    port: u16,
    shared: Arc<Shared>,
    accept: Option<(oneshot::Sender<()>, tokio::task::JoinHandle<()>)>,
}

thread_local! {
    static LAST_ERROR: RefCell<CString> = RefCell::new(CString::default());
}

fn set_error(msg: impl ToString) {
    let s = CString::new(msg.to_string().replace('\0', " ")).unwrap_or_default();
    LAST_ERROR.with(|e| *e.borrow_mut() = s);
}

/// The last error `kwwt_server_start` met on this thread; valid until the
/// next kwwt call on it.
#[unsafe(no_mangle)]
pub extern "C" fn kwwt_last_error() -> *const c_char {
    LAST_ERROR.with(|e| e.borrow().as_ptr())
}

fn start(port: u16, path: &str, cb: kwwt_callbacks, ctx: *mut c_void) -> Result<(kwwt_server, String), String> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("kwwt")
        .enable_all()
        .build()
        .map_err(|e| format!("runtime: {e}"))?;

    // Chrome takes serverCertificateHashes only for an ECDSA certificate
    // valid for less than 14 days; wtransport's self-signed one is P-256.
    let identity = Identity::self_signed_builder()
        .subject_alt_names(["localhost", "127.0.0.1", "::1"])
        .from_now_utc()
        .validity_days(13)
        .build()
        .map_err(|e| format!("certificate: {e}"))?;
    let hash = identity.certificate_chain().as_slice()[0].hash();
    let hash = base64::engine::general_purpose::STANDARD.encode(AsRef::<[u8; 32]>::as_ref(&hash));

    let mut transport = quinn::TransportConfig::default();
    // BBR (quinn's, experimental) paces at the measured bottleneck rate
    // instead of filling buffers until loss as Cubic does: less queueing
    // delay for every frame behind it.
    transport.congestion_controller_factory(Arc::new(quinn::congestion::BbrConfig::default()));
    // Equal-priority streams go out in the order written (FIFO), so frames
    // arrive in capture order and a P-frame rarely waits on reordering;
    // a lost packet still holds only its own stream.
    transport.send_fairness(false);
    transport.datagram_send_buffer_size(DATAGRAM_SEND_BUFFER);

    let config = ServerConfig::builder()
        .with_bind_default(port) // [::]:port, dual-stack
        .with_custom_transport(identity, transport)
        .keep_alive_interval(Some(KEEP_ALIVE))
        .max_idle_timeout(Some(IDLE_TIMEOUT))
        .map_err(|e| format!("idle timeout: {e}"))?
        .build();

    let endpoint = {
        let _guard = rt.enter();
        Arc::new(Endpoint::server(config).map_err(|e| format!("bind UDP port {port}: {e}"))?)
    };
    let port = endpoint.local_addr().map_err(|e| e.to_string())?.port();
    let shared = Arc::new(Shared {
        cb: Callbacks { cb, ctx },
        path: path.to_owned(),
        sessions: Mutex::new(HashMap::new()),
        next_id: AtomicU64::new(1),
        uni_limit: AtomicUsize::new(UNI_LIMIT),
    });
    let (stop_tx, stop_rx) = oneshot::channel();
    let accept = rt.spawn(accept_loop(endpoint.clone(), shared.clone(), stop_rx));
    let accept = Some((stop_tx, accept));
    Ok((kwwt_server { rt: Some(rt), endpoint, port, shared, accept }, hash))
}

/// Ends on `stop`: kwwt_server_stop waits for that before closing the
/// endpoint, as wtransport's accept() panics on a closed endpoint.
async fn accept_loop(endpoint: Arc<Endpoint<Server>>, shared: Arc<Shared>, mut stop: oneshot::Receiver<()>) {
    loop {
        let incoming = tokio::select! {
            i = endpoint.accept() => i,
            _ = &mut stop => return,
        };
        tokio::spawn(handle(incoming, shared.clone()));
    }
}

/// One incoming connection: the HTTP/3 CONNECT, the token, the offer to
/// `on_session`, then the session's tasks.
async fn handle(incoming: IncomingSession, shared: Arc<Shared>) {
    let Ok(request) = incoming.await else { return };
    if request.path().split('?').next() != Some(shared.path.as_str()) {
        request.not_found().await;
        return;
    }
    let Ok(conn) = request.accept().await else { return };

    let token = tokio::time::timeout(TOKEN_TIMEOUT, async {
        let (send, mut recv) = conn.accept_bi().await.ok()?;
        let mut n = [0u8; 2];
        recv.read_exact(&mut n).await.ok()?;
        let mut token = vec![0u8; u16::from_le_bytes(n) as usize];
        recv.read_exact(&mut token).await.ok()?;
        Some((send, recv, token))
    })
    .await;
    let Ok(Some((send, recv, token))) = token else {
        conn.close(VarInt::from_u32(1), b"no token");
        return;
    };

    let id = shared.next_id.fetch_add(1, Relaxed);
    let (uni_tx, uni_rx) = mpsc::unbounded_channel();
    let (stream_tx, stream_rx) = mpsc::unbounded_channel();
    let session = Arc::new(Session {
        conn: conn.clone(),
        uni_tx,
        stream_tx,
        pending_uni: AtomicUsize::new(0),
        pending_stream: AtomicUsize::new(0),
        local_close: AtomicBool::new(false),
    });
    // Registered before the offer so on_session may already send.
    shared.sessions.lock().unwrap().insert(id, session.clone());
    if !shared.cb.session(id, &token) {
        shared.take(id);
        conn.close(VarInt::from_u32(2), b"refused");
        return;
    }

    tokio::spawn(read_stream(id, recv, shared.clone()));
    tokio::spawn(read_datagrams(id, conn.clone(), shared.clone()));
    tokio::spawn(write_uni(uni_rx, session.clone()));
    tokio::spawn(write_stream(send, stream_rx, session.clone()));

    let reason = match conn.closed().await {
        _ if session.local_close.load(Relaxed) => KWWT_CLOSED_LOCAL,
        // Not kwwt's close: wtransport's driver closes the QUIC connection
        // itself when the tab sends CLOSE_WEBTRANSPORT_SESSION (wt.close()).
        ConnectionError::LocallyClosed => KWWT_CLOSED_PEER,
        ConnectionError::ApplicationClosed(_) | ConnectionError::ConnectionClosed(_) => KWWT_CLOSED_PEER,
        ConnectionError::TimedOut => KWWT_CLOSED_TIMEOUT,
        _ => KWWT_CLOSED_ERROR,
    };
    if shared.take(id).is_some() {
        shared.cb.closed(id, reason);
    }
}

/// Hands on_stream_data one whole record at a time, its u32 length included.
async fn read_stream(id: u64, mut recv: RecvStream, shared: Arc<Shared>) {
    let mut buf = Vec::new();
    loop {
        let mut len = [0u8; 4];
        if recv.read_exact(&mut len).await.is_err() {
            return; // finished or closed: the closer reports it
        }
        let n = u32::from_le_bytes(len) as usize;
        if n == 0 || n > MAX_RECORD {
            if let Some(s) = shared.get(id) {
                s.conn.close(VarInt::from_u32(3), b"bad record");
            }
            return;
        }
        buf.clear();
        buf.extend_from_slice(&len);
        buf.resize(4 + n, 0);
        if recv.read_exact(&mut buf[4..]).await.is_err() {
            return;
        }
        shared.cb.stream_data(id, &buf);
    }
}

async fn read_datagrams(id: u64, conn: Connection, shared: Arc<Shared>) {
    while let Ok(d) = conn.receive_datagram().await {
        shared.cb.datagram(id, d.payload().as_ref());
    }
}

/// Opens the uni streams in the order records were queued, then writes each
/// in a task of its own so that a frame stuck behind loss or flow control
/// holds no later one. A record counts in `pending_uni` until acknowledged.
async fn write_uni(mut rx: mpsc::UnboundedReceiver<UniJob>, s: Arc<Session>) {
    loop {
        let job = tokio::select! {
            job = rx.recv() => match job { Some(j) => j, None => return },
            _ = s.conn.closed() => return,
        };
        let opened = match s.conn.open_uni().await {
            Ok(opening) => opening.await.ok(),
            Err(_) => None,
        };
        let Some(mut stream) = opened else {
            s.pending_uni.fetch_sub(job.data.len(), Relaxed);
            continue;
        };
        stream.set_priority(job.priority);
        let s = s.clone();
        tokio::spawn(async move {
            let _ = write_finish(&mut stream, &job.data).await;
            s.pending_uni.fetch_sub(job.data.len(), Relaxed);
        });
    }
}

async fn write_finish(stream: &mut SendStream, data: &[u8]) -> Result<(), wtransport::error::StreamWriteError> {
    stream.write_all(data).await?;
    stream.finish().await // completes when the peer acknowledged it all
}

async fn write_stream(mut send: SendStream, mut rx: mpsc::UnboundedReceiver<Vec<u8>>, s: Arc<Session>) {
    loop {
        let data = tokio::select! {
            d = rx.recv() => match d { Some(d) => d, None => return },
            _ = s.conn.closed() => return,
        };
        let ok = send.write_all(&data).await.is_ok();
        s.pending_stream.fetch_sub(data.len(), Relaxed);
        if !ok {
            return;
        }
    }
}

/// Reserves `n` bytes against `limit`; a record larger than the limit still
/// goes when nothing is pending, else it could never be sent.
fn reserve(pending: &AtomicUsize, n: usize, limit: usize) -> bool {
    pending
        .try_update(Relaxed, Relaxed, |p| (p == 0 || p + n <= limit).then_some(p + n))
        .is_ok()
}

unsafe fn slice<'a>(data: *const u8, n: usize) -> Option<&'a [u8]> {
    if n == 0 {
        Some(&[])
    } else if data.is_null() {
        None
    } else {
        Some(unsafe { std::slice::from_raw_parts(data, n) })
    }
}

/// See include/kwwt.h.
///
/// # Safety
/// `path` a C string, `out_cert_sha256_b64` NULL or 64 writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kwwt_server_start(
    port: u16,
    path: *const c_char,
    cb: kwwt_callbacks,
    ctx: *mut c_void,
    out_cert_sha256_b64: *mut c_char,
) -> *mut kwwt_server {
    if path.is_null() {
        set_error("path is NULL");
        return std::ptr::null_mut();
    }
    let path = unsafe { CStr::from_ptr(path) }.to_string_lossy();
    let path = if path.starts_with('/') { path.into_owned() } else { format!("/{path}") };
    match start(port, &path, cb, ctx) {
        Ok((server, hash)) => {
            if !out_cert_sha256_b64.is_null() {
                let bytes = hash.as_bytes(); // 44 ASCII characters
                unsafe {
                    std::ptr::copy_nonoverlapping(bytes.as_ptr().cast(), out_cert_sha256_b64, bytes.len());
                    *out_cert_sha256_b64.add(bytes.len()) = 0;
                }
            }
            Box::into_raw(Box::new(server))
        }
        Err(e) => {
            set_error(e);
            std::ptr::null_mut()
        }
    }
}

/// # Safety
/// `server` from `kwwt_server_start` or NULL.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kwwt_server_port(server: *const kwwt_server) -> u16 {
    unsafe { server.as_ref() }.map_or(0, |s| s.port)
}

/// # Safety
/// `server` from `kwwt_server_start` or NULL, not used after; never from a
/// callback.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kwwt_server_stop(server: *mut kwwt_server) {
    if server.is_null() {
        return;
    }
    let mut server = unsafe { Box::from_raw(server) };
    let rt = server.rt.take().unwrap();
    let (stop_tx, accept) = server.accept.take().unwrap();
    let _ = stop_tx.send(());
    let _ = rt.block_on(accept);
    let sessions: Vec<Arc<Session>> = server.shared.sessions.lock().unwrap().values().cloned().collect();
    for s in &sessions {
        s.local_close.store(true, Relaxed);
        s.conn.close(VarInt::from_u32(0), b"stop");
    }
    server.endpoint.close(VarInt::from_u32(0), b"stop");
    // Let the CONNECTION_CLOSE frames go out and the closers report.
    rt.block_on(async {
        let _ = tokio::time::timeout(Duration::from_millis(300), server.endpoint.wait_idle()).await;
    });
    rt.shutdown_timeout(Duration::from_secs(1));
    // Sessions the closers did not get to.
    let rest: Vec<u64> = server.shared.sessions.lock().unwrap().drain().map(|(id, _)| id).collect();
    for id in rest {
        server.shared.cb.closed(id, KWWT_CLOSED_LOCAL);
    }
}

unsafe fn session(server: *const kwwt_server, id: u64) -> Option<Arc<Session>> {
    unsafe { server.as_ref() }?.shared.get(id)
}

/// # Safety
/// `server` from `kwwt_server_start`; `data` n readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kwwt_send_uni(server: *const kwwt_server, id: u64, data: *const u8, n: usize, priority: i32) -> i32 {
    let Some(data) = (unsafe { slice(data, n) }) else { return -EINVAL };
    let Some(server) = (unsafe { server.as_ref() }) else { return -EINVAL };
    let Some(s) = server.shared.get(id) else { return -ENOENT };
    if !reserve(&s.pending_uni, n, server.shared.uni_limit.load(Relaxed)) {
        return -EAGAIN;
    }
    if s.uni_tx.send(UniJob { data: data.to_vec(), priority }).is_err() {
        s.pending_uni.fetch_sub(n, Relaxed);
        return -ENOTCONN;
    }
    0
}

/// # Safety
/// `server` from `kwwt_server_start`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kwwt_set_uni_limit(server: *const kwwt_server, bytes: usize) {
    if let Some(server) = unsafe { server.as_ref() } {
        server.shared.uni_limit.store(bytes, Relaxed);
    }
}

/// # Safety
/// `server` from `kwwt_server_start`; `data` n readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kwwt_send_stream(server: *const kwwt_server, id: u64, data: *const u8, n: usize) -> i32 {
    let Some(data) = (unsafe { slice(data, n) }) else { return -EINVAL };
    let Some(s) = (unsafe { session(server, id) }) else { return -ENOENT };
    if !reserve(&s.pending_stream, n, STREAM_LIMIT) {
        return -EAGAIN;
    }
    if s.stream_tx.send(data.to_vec()).is_err() {
        s.pending_stream.fetch_sub(n, Relaxed);
        return -ENOTCONN;
    }
    0
}

/// # Safety
/// `server` from `kwwt_server_start`; `data` n readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kwwt_send_datagram(server: *const kwwt_server, id: u64, data: *const u8, n: usize) -> i32 {
    let Some(data) = (unsafe { slice(data, n) }) else { return -EINVAL };
    let Some(s) = (unsafe { session(server, id) }) else { return -ENOENT };
    match s.conn.send_datagram(data) {
        Ok(()) => 0,
        Err(SendDatagramError::TooLarge) => -EMSGSIZE,
        Err(SendDatagramError::UnsupportedByPeer) => -EOPNOTSUPP,
        Err(SendDatagramError::NotConnected) => -ENOTCONN,
    }
}

/// # Safety
/// `server` from `kwwt_server_start`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kwwt_max_datagram(server: *const kwwt_server, id: u64) -> usize {
    unsafe { session(server, id) }.and_then(|s| s.conn.max_datagram_size()).unwrap_or(0)
}

/// # Safety
/// `server` from `kwwt_server_start`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kwwt_close_session(server: *const kwwt_server, id: u64) {
    if let Some(s) = unsafe { session(server, id) } {
        s.local_close.store(true, Relaxed);
        s.conn.close(VarInt::from_u32(0), b"");
    }
}

/// # Safety
/// `server` from `kwwt_server_start`; `out` writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn kwwt_get_stats(server: *const kwwt_server, id: u64, out: *mut kwwt_stats) -> i32 {
    let Some(out) = (unsafe { out.as_mut() }) else { return -EINVAL };
    let Some(s) = (unsafe { session(server, id) }) else { return -ENOENT };
    let st = s.conn.quic_connection().stats();
    *out = kwwt_stats {
        rtt_us: st.path.rtt.as_micros() as u64,
        min_rtt_us: st.path.min_rtt.as_micros() as u64,
        cwnd: st.path.cwnd,
        bytes_sent: st.udp_tx.bytes,
        bytes_received: st.udp_rx.bytes,
        packets_sent: st.path.sent_packets,
        packets_lost: st.path.lost_packets,
        bytes_lost: st.path.lost_bytes,
        congestion_events: st.path.congestion_events,
        pending_uni: s.pending_uni.load(Relaxed) as u64,
        pending_stream: s.pending_stream.load(Relaxed) as u64,
        mtu: st.path.current_mtu as u32,
        max_datagram: s.conn.max_datagram_size().unwrap_or(0) as u32,
    };
    0
}
