//! Live Windows-to-WSL2 transport probe using an ephemeral Linux AF_UNIX daemon.
//! Run: `cargo run --locked -p machina-wsl-relay --example wsl_live_probe -- Ubuntu`

use machina_platform::{
    AuthSecret, ClientRole, DEFAULT_MAX_FRAME_BYTES, DistroId, ExecutionHost, HandshakeConfig,
    LocalEndpoint, LocalListener, LocalStream, PacketStatus, RequestPacket, ResponsePacket,
    RpcOperation, ServerHandshakeConfig, TransportError, client_handshake, read_request_packet,
    read_response_packet, server_handshake, write_request_packet, write_response_packet,
};
use machina_wsl_relay::{RelayConfig, SubprocessBridgeUpstream, WslRelay};
use serde_json::json;
use std::{sync::Arc, time::Duration};

const TIMEOUT: Duration = Duration::from_secs(5);

const PYTHON_BRIDGE_AND_DAEMON: &str = r#"
import hashlib, hmac, json, os, secrets, shutil, socket, struct, sys, tempfile, threading

DISTRO = sys.argv[1]
SECRET_HEX = sys.stdin.buffer.readline().decode("ascii").strip()
SECRET = bytes.fromhex(SECRET_HEX)
SERVER_ID = "wsl-live-probe"
MAX_FRAME = 262144
MAX_HS = 4096

def read_exact(read_fn, n):
    out = bytearray()
    while len(out) < n:
        chunk = read_fn(n - len(out))
        if not chunk:
            raise EOFError("eof")
        out.extend(chunk)
    return bytes(out)

def read_frame(read_fn, limit):
    n = struct.unpack(">I", read_exact(read_fn, 4))[0]
    if n == 0 or n > limit:
        raise ValueError("bad frame len")
    return read_exact(read_fn, n)

def write_frame(write_fn, flush_fn, data):
    write_fn(struct.pack(">I", len(data)) + data)
    flush_fn()

def canon_host(d):
    b = d.encode("utf-8")
    return b"wsl\x00" + struct.pack(">I", len(b)) + b

def len_prefixed(s):
    b = s.encode("utf-8")
    return struct.pack(">I", len(b)) + b

def server_hs(read_fn, write_fn, flush_fn, allowed_role):
    sn = secrets.token_bytes(32)
    ch = json.dumps({"protocolVersion":1,"host":{"kind":"wsl","distro":DISTRO},"serverNonce":sn.hex(),"serverId":SERVER_ID}).encode()
    write_frame(write_fn, flush_fn, ch)
    auth = json.loads(read_frame(read_fn, MAX_HS).decode())
    if auth["protocolVersion"] != 1 or auth["expectedHost"] != {"kind":"wsl","distro":DISTRO}:
        raise ValueError("mismatch")
    if auth["clientRole"] != allowed_role:
        raise ValueError("unauthorized")
    cn = bytes.fromhex(auth["clientNonce"])
    c_msg = b"machina-transport-v1\x00client\x00" + struct.pack(">H",1) + canon_host(DISTRO) + len_prefixed(SERVER_ID) + sn + cn + auth["clientRole"].encode()
    expected = hmac.new(SECRET, c_msg, hashlib.sha256).digest()
    if not hmac.compare_digest(bytes.fromhex(auth["mac"]), expected):
        raise ValueError("auth failed")
    s_msg = b"machina-transport-v1\x00server\x00" + struct.pack(">H",1) + canon_host(DISTRO) + len_prefixed(SERVER_ID) + sn + cn
    confirm = hmac.new(SECRET, s_msg, hashlib.sha256).digest()
    write_frame(write_fn, flush_fn, json.dumps({"mac":confirm.hex()}).encode())

def run_unix_daemon(sock_path, ready_ev, stop_ev):
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(sock_path)
    os.chmod(sock_path, 0o600)
    srv.listen(4)
    srv.settimeout(0.2)
    ready_ev.set()
    try:
        while not stop_ev.is_set():
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            with conn:
                conn.settimeout(5.0)
                f_r = conn.makefile("rb", buffering=0)
                f_w = conn.makefile("wb", buffering=0)
                server_hs(f_r.read, f_w.write, f_w.flush, "relay")
                while True:
                    try:
                        raw = read_frame(f_r.read, MAX_FRAME)
                    except (EOFError, OSError):
                        break
                    hlen = struct.unpack(">H", raw[:2])[0]
                    hdr = json.loads(raw[2:2+hlen].decode())
                    payload = raw[2+hlen:]
                    rh = json.dumps({"protocolVersion":1,"requestId":hdr["requestId"],"host":{"kind":"wsl","distro":DISTRO},"status":"ok"}).encode()
                    write_frame(f_w.write, f_w.flush, struct.pack(">H", len(rh)) + rh + payload)
    finally:
        srv.close()

tmpdir = tempfile.mkdtemp(prefix="machina-wsl-")
os.chmod(tmpdir, 0o700)
sock_path = os.path.join(tmpdir, "s.sock")
ready_ev = threading.Event()
stop_ev = threading.Event()
t = threading.Thread(target=run_unix_daemon, args=(sock_path, ready_ev, stop_ev), daemon=True)
t.start()
ready_ev.wait(timeout=5.0)
try:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as up:
        up.connect(sock_path)
        def pump(src_read, dst_write, dst_flush):
            try:
                while True:
                    frame = read_frame(src_read, MAX_FRAME)
                    write_frame(dst_write, dst_flush, frame)
            except (EOFError, OSError, ValueError):
                stop_ev.set()
        up_r = up.makefile("rb", buffering=0)
        up_w = up.makefile("wb", buffering=0)
        t1 = threading.Thread(target=pump, args=(sys.stdin.buffer.read, up_w.write, up_w.flush), daemon=True)
        t1.start()
        pump(up_r.read, sys.stdout.buffer.write, sys.stdout.buffer.flush)
finally:
    stop_ev.set()
    shutil.rmtree(tmpdir, ignore_errors=True)
"#;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn ensure(cond: bool, msg: &'static str) -> Result<()> {
    if cond { Ok(()) } else { Err(msg.into()) }
}

async fn spawn_windows_echo(
    win_ep: &LocalEndpoint,
    secret: AuthSecret,
) -> Result<tokio::task::JoinHandle<std::result::Result<(), TransportError>>> {
    let mut win_listener = LocalListener::bind(win_ep)?;
    Ok(tokio::spawn(async move {
        let mut s = win_listener.accept().await?;
        server_handshake(
            &mut s,
            &ServerHandshakeConfig {
                protocol_version: 1,
                bound_host: ExecutionHost::Windows,
                server_id: "win-live".into(),
                secret,
                allowed_roles: vec![ClientRole::Shell],
                timeout: TIMEOUT,
            },
        )
        .await?;
        let (mut r, mut w) = tokio::io::split(s);
        let req = read_request_packet(&mut r, DEFAULT_MAX_FRAME_BYTES).await?;
        write_response_packet(
            &mut w,
            &ResponsePacket {
                protocol_version: 1,
                request_id: req.request_id,
                host: ExecutionHost::Windows,
                status: PacketStatus::Ok,
                payload: req.payload,
            },
            DEFAULT_MAX_FRAME_BYTES,
        )
        .await
    }))
}

async fn send_and_expect_echo(
    stream: &mut LocalStream,
    request_id: u64,
    host: ExecutionHost,
    payload: Vec<u8>,
    msg: &'static str,
) -> Result<()> {
    write_request_packet(
        stream,
        &RequestPacket {
            protocol_version: 1,
            request_id,
            host,
            operation: RpcOperation::Submit,
            payload: payload.clone(),
        },
        16 * 1024,
    )
    .await?;
    let resp = read_response_packet(stream, 16 * 1024).await?;
    ensure(
        resp.status == PacketStatus::Ok && resp.payload == payload,
        msg,
    )
}

async fn verify_roundtrip_and_isolation(
    relay_ep: &LocalEndpoint,
    win_ep: &LocalEndpoint,
    relay: machina_wsl_relay::RelayHandle,
    distro_name: &str,
    wsl_host: ExecutionHost,
    secret: AuthSecret,
) -> Result<()> {
    let mut wsl_stream = LocalStream::connect(relay_ep).await?;
    client_handshake(
        &mut wsl_stream,
        &HandshakeConfig {
            protocol_version: 1,
            expected_host: wsl_host.clone(),
            secret: secret.clone(),
            role: ClientRole::Shell,
            timeout: TIMEOUT,
        },
    )
    .await?;
    let payload = serde_json::to_vec(&json!({
        "protocolVersion": 1,
        "scope": {
            "host": { "kind": "wsl", "distro": distro_name },
            "worktreeId": "Oak/live", "providerId": "probe", "profileId": 1,
            "sessionId": "main", "attemptId": "a1"
        },
        "command": { "kind": "saveDraft", "text": "wsl-live-ok" }
    }))?;
    send_and_expect_echo(
        &mut wsl_stream,
        1,
        wsl_host.clone(),
        payload.clone(),
        "WSL round-trip mismatch",
    )
    .await?;

    let mut wrong = LocalStream::connect(relay_ep).await?;
    let wrong_host =
        ExecutionHost::Wsl(DistroId::new("WrongDistro").map_err(|_| TransportError::InvalidFrame)?);
    let wrong_res = client_handshake(
        &mut wrong,
        &HandshakeConfig {
            protocol_version: 1,
            expected_host: wrong_host,
            secret: secret.clone(),
            role: ClientRole::Shell,
            timeout: TIMEOUT,
        },
    )
    .await;
    ensure(
        wrong_res == Err(TransportError::HostMismatch),
        "expected wrong-distro refusal",
    )?;

    relay.shutdown().await;
    let dropped = write_request_packet(
        &mut wsl_stream,
        &RequestPacket {
            protocol_version: 1,
            request_id: 2,
            host: wsl_host,
            operation: RpcOperation::Submit,
            payload,
        },
        16 * 1024,
    )
    .await;
    ensure(
        dropped.is_err()
            || read_response_packet(&mut wsl_stream, 16 * 1024)
                .await
                .is_err(),
        "expected WSL failure after relay shutdown",
    )?;

    let mut win_stream = LocalStream::connect(win_ep).await?;
    client_handshake(
        &mut win_stream,
        &HandshakeConfig {
            protocol_version: 1,
            expected_host: ExecutionHost::Windows,
            secret,
            role: ClientRole::Shell,
            timeout: TIMEOUT,
        },
    )
    .await?;
    send_and_expect_echo(
        &mut win_stream,
        1,
        ExecutionHost::Windows,
        b"{\"win\":\"alive\"}".to_vec(),
        "Windows host did not stay healthy",
    )
    .await
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    let distro_name = std::env::args().nth(1).unwrap_or_else(|| "Ubuntu".into());
    let distro = DistroId::new(distro_name.clone()).map_err(|_| TransportError::InvalidFrame)?;
    let wsl_host = ExecutionHost::Wsl(distro.clone());
    let secret = AuthSecret::generate()?;
    let dir = tempfile::tempdir()?;
    let win_ep = LocalEndpoint::ephemeral(dir.path(), "live-win")?;
    let relay_ep = LocalEndpoint::ephemeral(dir.path(), "live-wsl")?;
    let win_task = spawn_windows_echo(&win_ep, secret.clone()).await?;

    let init_line = format!("{}\n", secret.to_hex()).into_bytes();
    let upstream = Arc::new(
        SubprocessBridgeUpstream::new(
            "wsl.exe".into(),
            vec![
                "-d".into(),
                distro_name.clone(),
                "--".into(),
                "python3".into(),
                "-c".into(),
                PYTHON_BRIDGE_AND_DAEMON.into(),
                distro_name.clone(),
            ],
        )
        .with_init_stdin(init_line),
    );
    let relay = WslRelay::bind_local(
        relay_ep.clone(),
        RelayConfig {
            distro,
            client_secret: secret.clone(),
            upstream_secret: secret.clone(),
            max_frame_bytes: 16 * 1024,
            handshake_timeout: TIMEOUT,
            write_timeout: Duration::from_secs(2),
            max_connections: 4,
        },
        upstream,
    )?;
    verify_roundtrip_and_isolation(&relay_ep, &win_ep, relay, &distro_name, wsl_host, secret)
        .await?;
    win_task.await??;

    println!(
        "WSL2 live probe PASSED for distro={distro_name}: authenticated AF_UNIX round-trip, wrong-distro refusal, and isolated relay drop with Windows alive"
    );
    Ok(())
}
