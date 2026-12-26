//! FeatherProbe Agent: outbound-only WSS probe.
//! The main thread polls the WebSocket and bounded PTY queues together.
//! Metrics, plugin jobs and heartbeats share the same deadline loop.

mod health;
mod plugins;
mod reporting;
mod tcp;
mod terminal;
mod transport;
mod uninstall;

use transport::Ws;
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::ffi::CString;
use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tungstenite::{client_tls, connect, Message};

const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const TERM_IDLE_TIMEOUT: Duration = Duration::from_secs(600);
/// Max simultaneous terminal sessions on this agent (server enforces too).
const MAX_TERM_SESSIONS: usize = 4;
/// Per-session replay buffer cap: recent output kept for browser reattach.
const TERM_REPLAY_CAP: usize = 64 * 1024;
/// Binary terminal frame: [version=1][flags][sid_len][session_id][payload].
/// flags bit0 = replay (payload then starts with [attach_id_len][attach_id]).
const FRAME_VERSION: u8 = 1;
const FRAME_FLAG_REPLAY: u8 = 0x01;

// ---------------------------------------------------------------- logging

fn log(msg: &str) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // civil-from-days (Howard Hinnant's algorithm), UTC
    let days = (secs / 86400) as i64;
    let tod = secs % 86400;
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    eprintln!(
        "[{:04}-{:02}-{:02} {:02}:{:02}:{:02}Z] {}",
        y,
        m,
        d,
        tod / 3600,
        (tod % 3600) / 60,
        tod % 60,
        msg
    );
}

// ---------------------------------------------------------------- config

struct Config {
    server: String,
    id: String,
    ws_ping_secs: u64,
    dead_after_secs: u64,
    token: String,
    interval: u64,
}

fn setting(names: &[&str]) -> Option<String> {
    names.iter().find_map(|name| {
        std::env::var_os(format!("FEATHERPROBE_{name}"))
            // Invalid text must never fall back to a privileged default.
            .map(|value| value.into_string().unwrap_or_default())
    })
}

fn print_help() {
    println!(
        "FeatherProbe Agent {AGENT_VERSION} - 羽毛探针\n\
         \n\
         USAGE:\n    featherprobe-agent --server <ws://host:port|wss://host> --id <server_id> --token <token> [--interval <secs>]\n\
         \n\
         OPTIONS:\n\
         \x20   --server <url>    Server base URL without path, ws/wss or http/https\n\
         \x20                     (env: FEATHERPROBE_SERVER)\n\
         \x20   --id <id>         Server id (env: FEATHERPROBE_ID or FEATHERPROBE_SERVER_ID)\n\
         \x20   --token <token>   Bearer token (env: FEATHERPROBE_TOKEN)\n\
         \x20   --interval <secs> Metrics interval in seconds, default 5 (env: FEATHERPROBE_INTERVAL)\n\
         \x20   FEATHERPROBE_PLUGIN_INSTALL=1    Allow signed plugins and the optional SSH summary collector (root, WSS)\n\
         \x20   FEATHERPROBE_ALLOW_UNINSTALL=1  Allow verified panel removal (standard root systemd unit, WSS, off by default)\n\
         \x20   --help            Show this help\n\
         \n\
         Proxy: HTTPS_PROXY/https_proxy (wss) or HTTP_PROXY/http_proxy (ws),\n\
         falling back to ALL_PROXY/all_proxy, are honoured via HTTP CONNECT\n\
         (http://[user:pass@]host[:port]); NO_PROXY/no_proxy bypasses hosts.\n\
         \n\
         Precedence: command line, FEATHERPROBE_*."
    );
}

fn parse_config() -> Result<Config, String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut server = setting(&["SERVER"]);
    let mut id = setting(&["ID", "SERVER_ID"]);
    let mut token = setting(&["TOKEN"]);
    // Keepalive tuning (env-only; defaults are the production values).
    // Tests shorten these to exercise dead-connection detection quickly.
    let ws_ping_secs: u64 = setting(&["WS_PING_SECS"])
        .and_then(|v| v.parse().ok()).filter(|v| *v >= 1).unwrap_or(20);
    let dead_after_secs: u64 = setting(&["DEAD_AFTER_SECS"])
        .and_then(|v| v.parse().ok()).filter(|v| *v >= 2).unwrap_or(60);
    let mut interval: u64 = setting(&["INTERVAL"])
        .and_then(|v| v.parse().ok())
        .unwrap_or(5);
    let mut i = 0;
    while i < args.len() {
        let (flag, inline_val) = match args[i].split_once('=') {
            Some((f, v)) => (f.to_string(), Some(v.to_string())),
            None => (args[i].clone(), None),
        };
        let take = |i: &mut usize| -> Result<String, String> {
            if let Some(v) = &inline_val {
                return Ok(v.clone());
            }
            *i += 1;
            args.get(*i)
                .cloned()
                .ok_or_else(|| format!("missing value for {flag}"))
        };
        match flag.as_str() {
            "--help" | "-h" => {
                print_help();
                std::process::exit(0);
            }
            "--server" => server = Some(take(&mut i)?),
            "--id" => id = Some(take(&mut i)?),
            "--token" => token = Some(take(&mut i)?),
            "--interval" => {
                interval = take(&mut i)?
                    .parse()
                    .map_err(|_| "--interval must be a positive integer".to_string())?
            }
            other => return Err(format!("unknown argument: {other}")),
        }
        i += 1;
    }
    if interval == 0 {
        return Err("--interval must be >= 1".into());
    }
    Ok(Config {
        server: server.ok_or("--server (or FEATHERPROBE_SERVER) is required")?,
        id: id.ok_or("--id (or FEATHERPROBE_ID) is required")?,
        ws_ping_secs,
        dead_after_secs,
        token: token.ok_or("--token (or FEATHERPROBE_TOKEN) is required")?,
        interval,
    })
}

// ---------------------------------------------------------------- metrics

#[derive(Serialize)]
struct Hello {
    #[serde(rename = "type")]
    kind: &'static str,
    hostname: String,
    os: String,
    kernel: String,
    cpu_model: String,
    cpu_cores: u64,
    arch: &'static str,
    agent_version: &'static str,
    report_interval_secs: u64,
    term_sessions: Vec<String>,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(Default))]
struct Metrics {
    #[serde(rename = "type")]
    kind: &'static str,
    ts: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu_pct: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    iowait_pct: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    steal_pct: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu_psi: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mem_psi: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    io_psi: Option<f64>,
    mem_used: u64,
    mem_total: u64,
    swap_used: u64,
    swap_total: u64,
    disk_used: u64,
    disk_total: u64,
    net_rx_bps: u64,
    net_tx_bps: u64,
    net_rx_total: u64,
    net_tx_total: u64,
    load1: f64,
    load5: f64,
    load15: f64,
    uptime_sec: u64,
    tcp_conn: u64,
    process_count: u64,
    /// Agent<->server WebSocket RTT in ms, measured with a ping/pong
    /// probe every 30s. Omitted until the first pong comes back.
    #[serde(skip_serializing_if = "Option::is_none")]
    latency_ms: Option<f64>,
}

fn read_file(path: &str) -> String {
    std::fs::read_to_string(path).unwrap_or_default()
}

fn net_totals() -> (u64, u64) {
    let (mut rx, mut tx) = (0u64, 0u64);
    for line in read_file("/proc/net/dev").lines().skip(2) {
        if let Some((iface, rest)) = line.split_once(':') {
            if iface.trim() == "lo" {
                continue;
            }
            let f: Vec<u64> = rest
                .split_whitespace()
                .filter_map(|v| v.parse().ok())
                .collect();
            if f.len() >= 9 {
                rx += f[0];
                tx += f[8];
            }
        }
    }
    (rx, tx)
}

struct Sampler {
    cpu: health::Cpu,
    pressure: health::Pressure,
    prev_net: (u64, u64),
    prev_at: Instant,
}

impl Sampler {
    fn new() -> Self {
        Sampler {
            cpu: health::Cpu::new(),
            pressure: health::Pressure::default(),
            prev_net: net_totals(),
            prev_at: Instant::now(),
        }
    }

    fn collect(&mut self, latency_ms: Option<f64>) -> Metrics {
        let now = Instant::now();
        let elapsed = now.duration_since(self.prev_at).as_secs_f64().max(0.001);

        let [cpu_pct, iowait_pct, steal_pct] = self.cpu.sample();
        let [cpu_psi, mem_psi, io_psi] = self.pressure.sample(now);

        let net = net_totals();
        let net_rx_bps = (net.0.saturating_sub(self.prev_net.0) as f64 / elapsed) as u64;
        let net_tx_bps = (net.1.saturating_sub(self.prev_net.1) as f64 / elapsed) as u64;
        self.prev_net = net;
        self.prev_at = now;

        // memory (kB in /proc/meminfo)
        let (mut mem_total, mut mem_avail, mut swap_total, mut swap_free) = (0u64, 0u64, 0u64, 0u64);
        for line in read_file("/proc/meminfo").lines() {
            let mut it = line.split_whitespace();
            let (key, val) = (it.next().unwrap_or(""), it.next().unwrap_or("0"));
            let kb: u64 = val.parse().unwrap_or(0);
            match key {
                "MemTotal:" => mem_total = kb * 1024,
                "MemAvailable:" => mem_avail = kb * 1024,
                "SwapTotal:" => swap_total = kb * 1024,
                "SwapFree:" => swap_free = kb * 1024,
                _ => {}
            }
        }

        // disk: statvfs on /
        let (mut disk_total, mut disk_used) = (0u64, 0u64);
        unsafe {
            let mut st: libc::statvfs = std::mem::zeroed();
            let root = CString::new("/").unwrap();
            if libc::statvfs(root.as_ptr(), &mut st) == 0 {
                let fr = st.f_frsize as u64;
                disk_total = st.f_blocks as u64 * fr;
                disk_used = (st.f_blocks as u64).saturating_sub(st.f_bfree as u64) * fr;
            }
        }

        let load: Vec<f64> = read_file("/proc/loadavg")
            .split_whitespace()
            .take(3)
            .filter_map(|v| v.parse().ok())
            .collect();
        let uptime_sec = read_file("/proc/uptime")
            .split_whitespace()
            .next()
            .and_then(|v| v.parse::<f64>().ok())
            .unwrap_or(0.0) as u64;

        let tcp_conn = tcp::established();

        let process_count = std::fs::read_dir("/proc")
            .map(|rd| {
                rd.filter(|e| {
                    e.as_ref()
                        .map(|e| e.file_name().to_string_lossy().chars().all(|c| c.is_ascii_digit()))
                        .unwrap_or(false)
                })
                .count() as u64
            })
            .unwrap_or(0);

        Metrics {
            kind: "metrics",
            ts: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
            cpu_pct,
            iowait_pct,
            steal_pct,
            cpu_psi,
            mem_psi,
            io_psi,
            mem_used: mem_total.saturating_sub(mem_avail),
            mem_total,
            swap_used: swap_total.saturating_sub(swap_free),
            swap_total,
            disk_used,
            disk_total,
            net_rx_bps,
            net_tx_bps,
            net_rx_total: net.0,
            net_tx_total: net.1,
            load1: load.first().copied().unwrap_or(0.0),
            load5: load.get(1).copied().unwrap_or(0.0),
            load15: load.get(2).copied().unwrap_or(0.0),
            uptime_sec,
            tcp_conn,
            process_count,
            latency_ms,
        }
    }
}

fn cpu_model(cpuinfo: &str) -> String {
    let field = |key: &str| {
        cpuinfo
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find_map(|(name, value)| {
                (name.trim() == key && !value.trim().is_empty()).then(|| value.trim())
            })
    };
    if let Some(model) = field("model name") {
        return model.to_string();
    }
    // ARM64 Linux typically reports the CPU IDs instead of a model name.
    match (field("CPU implementer"), field("CPU part")) {
        (Some(vendor), Some(part)) => {
            format!("{} (implementer {vendor}, part {part})", std::env::consts::ARCH)
        }
        _ => String::new(),
    }
}

fn hello(term_sessions: Vec<String>, report_interval_secs: u64) -> Hello {
    let mut hostname = [0u8; 256];
    unsafe {
        libc::gethostname(hostname.as_mut_ptr() as *mut libc::c_char, hostname.len());
    }
    let hostname = String::from_utf8_lossy(
        &hostname[..hostname.iter().position(|&b| b == 0).unwrap_or(hostname.len())],
    )
    .into_owned();

    let os = read_file("/etc/os-release")
        .lines()
        .find_map(|l| l.strip_prefix("PRETTY_NAME="))
        .map(|v| v.trim().trim_matches('"').to_string())
        .unwrap_or_else(|| "Linux".into());

    let kernel = unsafe {
        let mut uts: libc::utsname = std::mem::zeroed();
        if libc::uname(&mut uts) == 0 {
            let p = uts.release.as_ptr();
            std::ffi::CStr::from_ptr(p).to_string_lossy().into_owned()
        } else {
            String::new()
        }
    };

    let cpuinfo = read_file("/proc/cpuinfo");
    let cpu_model = cpu_model(&cpuinfo);
    let cpu_cores = std::thread::available_parallelism()
        .map(|n| n.get() as u64)
        .unwrap_or_else(|_| cpuinfo.matches("processor").count().max(1) as u64);

    Hello {
        kind: "hello",
        hostname,
        os,
        kernel,
        cpu_model,
        cpu_cores,
        arch: std::env::consts::ARCH,
        agent_version: AGENT_VERSION,
        report_interval_secs,
        term_sessions,
    }
}

// ---------------------------------------------------------------- PTY

struct Pty {
    // Keep the descriptor live until both the session and its reader are gone.
    master: Arc<OwnedFd>,
    output: Arc<terminal::Output>,
    input: terminal::Input,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn set_winsize(fd: i32, cols: u16, rows: u16) {
    let ws = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    unsafe {
        libc::ioctl(fd, libc::TIOCSWINSZ, &ws);
    }
}

fn pick_shell() -> String {
    if let Ok(sh) = std::env::var("SHELL") {
        if !sh.is_empty() && std::path::Path::new(&sh).exists() {
            return sh;
        }
    }
    for cand in ["/bin/bash", "/bin/sh"] {
        if std::path::Path::new(cand).exists() {
            return cand.to_string();
        }
    }
    "/bin/sh".into()
}

fn shell_name(shell: &str) -> String {
    std::path::Path::new(shell)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "sh".into())
}

/// Account defaults for a terminal child when the service environment does
/// not carry the usual login-session variables.
fn passwd_defaults() -> (Option<String>, Option<String>) {
    unsafe {
        let pw = libc::getpwuid(libc::geteuid());
        if pw.is_null() {
            return (None, None);
        }
        let read = |p: *const libc::c_char| {
            if p.is_null() {
                None
            } else {
                Some(std::ffi::CStr::from_ptr(p).to_string_lossy().into_owned())
                    .filter(|s| !s.is_empty())
            }
        };
        (read((*pw).pw_name), read((*pw).pw_dir))
    }
}

fn hostname() -> String {
    let mut buf = [0u8; 256];
    let rc = unsafe {
        libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len())
    };
    if rc != 0 {
        return "localhost".into();
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let host = String::from_utf8_lossy(&buf[..end]).into_owned();
    // Short host name, matching Bash's \h.
    host.split('.').next().filter(|s| !s.is_empty()).unwrap_or("localhost").to_string()
}

/// Build the PTY child's argv/envp before fork. The child therefore only
/// performs async-signal-safe setup and execve; the agent's own environment
/// is never modified. Service configuration under either prefix is deliberately
/// excluded so terminal users cannot read the agent token from `env`.
const BASH_RCFILE_WRAPPER: &str = r#"
[ -f /etc/bash.bashrc ] && . /etc/bash.bashrc
[ -f /etc/bashrc ] && . /etc/bashrc
_np_system_ps1=$PS1
[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"
if [ -n "$NP_PROMPT_DEFAULT" ] && { [ -z "$PS1" ] || [ "$PS1" = "$_np_system_ps1" ]; }; then
  PS1='\[\e[32m\]🟢  \u@\h\[\e[0m\] : \[\e[34m\]🔵  \w\[\e[0m\] \$ '
fi
unset _np_system_ps1 NP_PROMPT_DEFAULT
"#;

fn terminal_exec_spec(shell: &str) -> io::Result<(Vec<CString>, Vec<CString>, bool)> {
    let name = shell_name(shell);
    let mut argv = vec![CString::new(name.clone()).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid shell name"))?];
    // Start known shells interactively under their real name. In
    // particular, Bash must not be invoked as `sh`, which changes its
    // startup-file behavior and commonly leaves a directory-less prompt.
    // Bash gets a memfd rcfile wrapper (fd 3, created in open_pty): the
    // system bashrc commonly overwrites an inherited PS1, so the wrapper
    // sources system + user startup files itself and only replaces the
    // prompt when it is still the system default. A user's own ~/.bashrc
    // prompt therefore still wins.
    let bash_rcfile = name == "bash";
    if bash_rcfile {
        argv.push(CString::new("--rcfile").unwrap());
        argv.push(CString::new("/dev/fd/3").unwrap());
        argv.push(CString::new("-i").unwrap());
    } else if matches!(name.as_str(), "sh" | "zsh" | "fish") {
        argv.push(CString::new("-i").unwrap());
    }

    let mut env: HashMap<String, std::ffi::OsString> = HashMap::new();
    for (key, value) in std::env::vars_os() {
        let key = key.to_string_lossy().into_owned();
        if key.starts_with("FEATHERPROBE_")
            || matches!(key.as_str(), "PWD" | "OLDPWD" | "SHLVL" | "_")
        {
            continue;
        }
        env.insert(key, value);
    }

    let (passwd_user, passwd_home) = passwd_defaults();
    if let Some(user) = passwd_user {
        env.entry("USER".into()).or_insert_with(|| user.clone().into());
        env.entry("LOGNAME".into()).or_insert_with(|| user.into());
    }
    if let Some(home) = passwd_home {
        env.entry("HOME".into()).or_insert_with(|| home.into());
    }
    env.entry("PATH".into()).or_insert_with(|| {
        "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".into()
    });
    env.insert("SHELL".into(), shell.into());
    env.insert("TERM".into(), "xterm-256color".into());

    // Only provide a default prompt; ~/.bashrc, $ENV and other user startup
    // files run after this and remain free to override it.
    let has_prompt = env.get("PS1").map(|v| !v.is_empty()).unwrap_or(false);
    if !has_prompt {
        if name == "bash" {
            // \[ \] marks ANSI sequences as zero-width for Bash readline;
            // without it, line wrapping and cursor positioning break.
            env.insert(
                "PS1".into(),
                "\\[\\e[32m\\]🟢 \\u@\\h\\[\\e[0m\\] : \\[\\e[34m\\]🔵 \\w\\[\\e[0m\\] \\$ ".into(),
            );
            env.insert("NP_PROMPT_DEFAULT".into(), "1".into());
        } else if name == "sh" {
            // POSIX sh has no \[ \] prompt markers; use raw ANSI escapes
            // and parameter expansion for the live working directory.
            let suffix = if unsafe { libc::geteuid() } == 0 { "#" } else { "$" };
            let user = env
                .get("USER")
                .map(|v| v.to_string_lossy().into_owned())
                .unwrap_or_else(|| "user".into());
            let host = hostname();
            env.insert(
                "PS1".into(),
                format!(
                    "\u{1b}[32m🟢  {user}@{host}\u{1b}[0m : \u{1b}[34m🔵  ${{PWD}}\u{1b}[0m {suffix} "
                )
                .into(),
            );
        }
    }

    let mut pairs: Vec<(String, std::ffi::OsString)> = env.into_iter().collect();
    pairs.sort_by(|a, b| a.0.cmp(&b.0));
    let envp = pairs
        .into_iter()
        .filter_map(|(key, value)| {
            let mut item = std::ffi::OsString::from(key);
            item.push("=");
            item.push(value);
            CString::new(item.to_string_lossy().as_bytes()).ok()
        })
        .collect();
    Ok((argv, envp, bash_rcfile))
}

/// Reap child; if it does not exit within ~1s after SIGTERM, SIGKILL it.
fn reap(pid: i32) {
    unsafe {
        for _ in 0..20 {
            let mut status = 0;
            let r = libc::waitpid(pid, &mut status, libc::WNOHANG);
            if r == pid || r < 0 {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        libc::kill(-pid, libc::SIGKILL);
        libc::kill(pid, libc::SIGKILL);
        let mut status = 0;
        libc::waitpid(pid, &mut status, 0);
    }
}

fn open_pty(cols: u16, rows: u16) -> io::Result<Pty> {
    let output = Arc::new(terminal::Output::new()?);
    let shell = pick_shell();
    let shell_c = CString::new(shell.clone())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid shell path"))?;
    let (mut argv, envp, bash_rcfile) = terminal_exec_spec(&shell)?;
    // Bash rcfile wrapper on a memfd (no temp file). Flags=0: the fd must
    // survive execve so Bash can read /dev/fd/3. If memfd is unavailable,
    // fall back to plain `bash -i` with the inherited default PS1.
    let mut rc_fd = -1i32;
    if bash_rcfile {
        let name = CString::new("featherprobe-rc").unwrap();
        rc_fd = unsafe { libc::memfd_create(name.as_ptr(), 0) };
        if rc_fd >= 0 {
            let bytes = BASH_RCFILE_WRAPPER.as_bytes();
            let written = unsafe {
                libc::write(rc_fd, bytes.as_ptr() as *const libc::c_void, bytes.len())
            };
            if written != bytes.len() as isize
                || unsafe { libc::lseek(rc_fd, 0, libc::SEEK_SET) } < 0
            {
                unsafe { libc::close(rc_fd) };
                rc_fd = -1;
            }
        }
        if rc_fd < 0 {
            argv = vec![
                CString::new("bash").unwrap(),
                CString::new("-i").unwrap(),
            ];
        }
    }
    let mut argv_ptrs: Vec<*const libc::c_char> = argv.iter().map(|arg| arg.as_ptr()).collect();
    argv_ptrs.push(std::ptr::null());
    let mut envp_ptrs: Vec<*const libc::c_char> = envp.iter().map(|item| item.as_ptr()).collect();
    envp_ptrs.push(std::ptr::null());

    let (mut master, mut slave) = (0i32, 0i32);
    let ws = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            &ws,
        )
    };
    if rc != 0 {
        if rc_fd >= 0 {
            unsafe { libc::close(rc_fd) };
        }
        return Err(io::Error::last_os_error());
    }

    let pid = unsafe { libc::fork() };
    if pid < 0 {
        unsafe {
            libc::close(master);
            libc::close(slave);
            if rc_fd >= 0 {
                libc::close(rc_fd);
            }
        }
        return Err(io::Error::last_os_error());
    }
    if pid == 0 {
        // child: new session, controlling tty, stdio = slave
        unsafe {
            libc::close(master);
            libc::setsid();
            libc::ioctl(slave, libc::TIOCSCTTY, 0);
            libc::dup2(slave, 0);
            libc::dup2(slave, 1);
            libc::dup2(slave, 2);
            if slave > 2 {
                libc::close(slave);
            }
            // Do not leak the agent's WebSocket or other service fds into
            // the shell. argv/envp were fully prepared before fork.
            let max_fd = libc::sysconf(libc::_SC_OPEN_MAX);
            let max_fd = if max_fd > 3 && max_fd < 65536 { max_fd as i32 } else { 1024 };
            if rc_fd >= 0 && rc_fd != 3 {
                libc::dup2(rc_fd, 3);
            }
            for fd in 3..max_fd {
                if rc_fd >= 0 && fd == 3 {
                    continue;
                }
                libc::close(fd);
            }
            libc::execve(shell_c.as_ptr(), argv_ptrs.as_ptr(), envp_ptrs.as_ptr());
            libc::_exit(127);
        }
    }
    // parent
    unsafe {
        if rc_fd >= 0 {
            libc::close(rc_fd);
        }
        libc::close(slave);
        let flags = libc::fcntl(master, libc::F_GETFL);
        libc::fcntl(master, libc::F_SETFL, flags | libc::O_NONBLOCK);
    }

    let master = Arc::new(unsafe { OwnedFd::from_raw_fd(master) });
    let reader = Arc::clone(&master);
    let queue = Arc::clone(&output);
    if let Err(e) = std::thread::Builder::new()
        .name("pty-reader".into())
        .stack_size(128 * 1024)
        .spawn(move || {
            queue.read_pty(reader.as_raw_fd());
            // Only the reader signals and reaps its child. A delayed close
            // cannot signal a recycled PID after the shell has exited.
            if queue.cancelled() {
                unsafe {
                    libc::kill(-pid, libc::SIGTERM);
                    libc::kill(pid, libc::SIGTERM);
                }
            }
            reap(pid);
            queue.finish();
        })
    {
        unsafe { libc::kill(pid, libc::SIGKILL); }
        reap(pid);
        return Err(e);
    }

    Ok(Pty { master, output, input: terminal::Input::default() })
}

impl Pty {
    fn close(&self) {
        self.output.cancel();
    }
}

// ---------------------------------------------------------------- session

/// One live terminal: PTY + replay ring buffer + last activity (input or
/// output). Sessions live in TermState, which outlives individual WS
/// connections: a dropped/reconnected agent link or a closed browser tab
/// does not kill shells; they end on manual close, shell exit, or the
/// idle timeout.
struct TermSession {
    pty: Pty,
    buffer: VecDeque<u8>,
    last_activity: Instant,
}

struct TermState {
    sessions: HashMap<String, TermSession>,
    cursor: usize,
}

impl TermState {
    fn new() -> Self {
        TermState { sessions: HashMap::new(), cursor: 0 }
    }

    fn wait(&self, ws: Option<&Ws>, mut timeout: Duration) -> io::Result<()> {
        // A pending network write takes priority over consuming more PTY data.
        // While offline, keep draining the queues into their replay rings.
        let mut fds = [terminal::interest(-1, 0); 2 * MAX_TERM_SESSIONS + 1];
        if let Some(ws) = ws {
            fds[0] = ws.interest();
        }
        for (i, sess) in self.sessions.values().enumerate() {
            timeout = timeout.min(TERM_IDLE_TIMEOUT.saturating_sub(sess.last_activity.elapsed()));
            if !ws.is_some_and(Ws::blocked) {
                fds[2 * i + 1] = terminal::interest(sess.pty.output.ready_fd(), libc::POLLIN);
            }
            if sess.pty.input.pending() {
                fds[2 * i + 2] = terminal::interest(sess.pty.master.as_raw_fd(), libc::POLLOUT);
            }
        }
        terminal::wait(&mut fds[..2 * self.sessions.len() + 1], Some(timeout))
    }

    fn session_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.sessions.keys().cloned().collect();
        ids.sort();
        ids
    }
}

fn valid_session_id(sid: &str) -> bool {
    (8..=64).contains(&sid.len())
        && sid.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn encode_frame(sid: &str, flags: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(3 + sid.len() + payload.len());
    out.push(FRAME_VERSION);
    out.push(flags);
    out.push(sid.len() as u8);
    out.extend_from_slice(sid.as_bytes());
    out.extend_from_slice(payload);
    out
}

fn decode_frame(data: &[u8]) -> Option<(u8, String, &[u8])> {
    if data.len() < 3 || data[0] != FRAME_VERSION {
        return None;
    }
    let sid_len = data[2] as usize;
    if data.len() < 3 + sid_len {
        return None;
    }
    let sid = std::str::from_utf8(&data[3..3 + sid_len]).ok()?.to_string();
    if !valid_session_id(&sid) {
        return None;
    }
    Some((data[1], sid, &data[3 + sid_len..]))
}

fn append_replay(buf: &mut VecDeque<u8>, data: &[u8]) {
    if data.len() >= TERM_REPLAY_CAP {
        buf.clear();
        buf.extend(&data[data.len() - TERM_REPLAY_CAP..]);
        return;
    }
    // Evict before extending: a full 64 KiB ring must not grow to 128 KiB.
    let excess = (buf.len() + data.len()).saturating_sub(TERM_REPLAY_CAP);
    buf.drain(..excess);
    buf.extend(data);
}

/// One quantum per session, then return to network input and timers.
/// Each reader owns its session's queue, so a reused ID cannot inherit
/// queued bytes or an exit signal from the previous shell.
fn service_terminals(state: &mut TermState, mut ws: Option<&mut Ws>) -> Result<(), String> {
    for sess in state.sessions.values_mut() {
        sess.pty.input.flush(sess.pty.master.as_raw_fd());
    }
    if state.sessions.is_empty() || ws.as_deref().is_some_and(Ws::blocked) {
        return Ok(());
    }
    let start = Instant::now();
    let mut data = [0; terminal::QUANTUM];
    for _ in 0..state.sessions.len() {
        let pos = state.cursor % state.sessions.len();
        state.cursor = pos + 1;
        let (sid, sess) = state.sessions.iter_mut().nth(pos).unwrap();
        match sess.pty.output.take(&mut data) {
            None => continue,
            Some(0) => {
                let sid = sid.clone();
                state.sessions.remove(&sid);
                state.cursor = pos;
                log(&format!("terminal {sid} shell exited"));
                if let Some(ws) = ws.as_deref_mut() {
                    let msg = serde_json::json!({
                        "type": "term_closed", "session_id": sid, "reason": "exit"
                    });
                    ws.send(Message::Text(msg.to_string().into()))
                        .map_err(|_| "send terminal exit failed")?;
                }
            }
            Some(n) => {
                append_replay(&mut sess.buffer, &data[..n]);
                sess.last_activity = Instant::now();
                if let Some(ws) = ws.as_deref_mut() {
                    let frame = encode_frame(sid, 0, &data[..n]);
                    ws.send(Message::Binary(frame.into()))
                        .map_err(|_| "send terminal output failed")?;
                }
            }
        }
        if ws.as_deref().is_some_and(Ws::blocked) || start.elapsed() >= Duration::from_millis(2) {
            break;
        }
    }
    Ok(())
}

/// Close sessions idle (no input and no output) past the timeout.
fn expire_idle_sessions(state: &mut TermState, mut ws: Option<&mut Ws>) -> Result<(), String> {
    let expired: Vec<String> = state
        .sessions
        .iter()
        .filter(|(_, sess)| sess.last_activity.elapsed() >= TERM_IDLE_TIMEOUT)
        .map(|(sid, _)| sid.clone())
        .collect();
    for sid in expired {
        if let Some(sess) = state.sessions.remove(&sid) {
            log(&format!("terminal {sid} idle timeout, closing"));
            sess.pty.close();
            if let Some(ws) = ws.as_deref_mut() {
                let msg = serde_json::json!({
                    "type": "term_closed", "session_id": sid, "reason": "idle_timeout"
                });
                ws.send(Message::Text(msg.to_string().into()))
                    .map_err(|_| "send terminal timeout failed")?;
            }
        }
    }
    Ok(())
}

fn send_term_error(ws: &mut Ws, sid: &str, message: &str) -> Result<(), String> {
    let msg = serde_json::json!({
        "type": "term_error", "session_id": sid, "message": message
    });
    ws.send(Message::Text(msg.to_string().into()))
        .map_err(|_| "send terminal error failed".into())
}

/// Accept ws://, wss://, http:// and https:// panel origins; return the
/// full agent WebSocket URL.
fn agent_ws_url(server: &str) -> String {
    let base = server.trim().trim_end_matches('/');
    let base = if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else {
        base.to_string()
    };
    format!("{}/ws/agent", base.trim_end_matches('/'))
}

// ---------------------------------------------------------------- proxy

/// HTTP CONNECT proxy from the environment. Credentials are kept only in
/// memory for the Proxy-Authorization header and never logged.
struct Proxy {
    host: String,
    port: u16,
    auth: Option<String>, // base64(user:pass)
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn base64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let n = chunk.len();
        let v = ((chunk[0] as u32) << 16)
            | ((*chunk.get(1).unwrap_or(&0) as u32) << 8)
            | (*chunk.get(2).unwrap_or(&0) as u32);
        out.push(T[(v >> 18) as usize & 63] as char);
        out.push(T[(v >> 12) as usize & 63] as char);
        out.push(if n > 1 { T[(v >> 6) as usize & 63] as char } else { '=' });
        out.push(if n > 2 { T[v as usize & 63] as char } else { '=' });
    }
    out
}

/// Parse `http://[user:pass@]host[:port]` (scheme optional). Only plain
/// HTTP proxies are supported; https:// / socks5:// return an error.
fn parse_proxy(raw: &str) -> Result<Proxy, String> {
    let raw = raw.trim();
    let rest = if let Some(r) = raw.strip_prefix("http://") {
        r
    } else if raw.contains("://") {
        return Err("only http:// proxies are supported".into());
    } else {
        raw
    };
    let authority = rest.split('/').next().unwrap_or("");
    let (auth, hostport) = match authority.rsplit_once('@') {
        Some((userinfo, hp)) => {
            let decoded = percent_decode(userinfo);
            (Some(base64_encode(decoded.as_bytes())), hp)
        }
        None => (None, authority),
    };
    let (host, port) = if let Some(stripped) = hostport.strip_prefix('[') {
        // [ipv6]:port
        let (h, tail) = stripped
            .split_once(']')
            .ok_or("bad proxy host")?;
        let port = tail
            .strip_prefix(':')
            .and_then(|v| v.parse().ok())
            .unwrap_or(8080);
        (h.to_string(), port)
    } else {
        match hostport.rsplit_once(':') {
            Some((h, v)) if v.parse::<u16>().is_ok() => {
                (h.to_string(), v.parse().unwrap())
            }
            _ => (hostport.to_string(), 8080),
        }
    };
    if host.is_empty() {
        return Err("proxy host is empty".into());
    }
    Ok(Proxy { host, port, auth })
}

/// NO_PROXY matching: comma list, `*` bypasses all; entries may have a
/// leading dot and/or :port; a domain entry matches subdomains too.
fn no_proxy_match(host: &str, port: u16) -> bool {
    let list = std::env::var("NO_PROXY")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var("no_proxy").ok())
        .unwrap_or_default();
    let host_l = host.trim_matches(|c| c == '[' || c == ']').to_lowercase();
    for entry in list.split(',') {
        let entry = entry.trim().to_lowercase();
        if entry.is_empty() {
            continue;
        }
        if entry == "*" {
            return true;
        }
        let (eh, ep) = match entry.rsplit_once(':') {
            Some((h, v)) if v.parse::<u16>().is_ok() && !h.is_empty() => {
                (h.to_string(), v.parse::<u16>().ok())
            }
            _ => (entry.clone(), None),
        };
        if let Some(ep) = ep {
            if ep != port {
                continue;
            }
        }
        let eh = eh.trim_start_matches('.').trim_matches(|c| c == '[' || c == ']');
        if host_l == eh || host_l.ends_with(&format!(".{eh}")) {
            return true;
        }
    }
    false
}

/// Pick the proxy for a target: scheme-specific env first, then ALL_PROXY.
/// Returns None when unset/empty or the host is in NO_PROXY.
fn proxy_for(tls: bool, host: &str, port: u16) -> Result<Option<Proxy>, String> {
    if no_proxy_match(host, port) {
        return Ok(None);
    }
    let keys: &[&str] = if tls {
        &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
    } else {
        &["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    };
    for key in keys {
        if let Ok(v) = std::env::var(key) {
            if !v.trim().is_empty() {
                return parse_proxy(&v).map(Some);
            }
        }
    }
    Ok(None)
}

/// Split a ws/wss URL into (tls, host, port). Host keeps no brackets.
fn target_host_port(url: &str) -> (bool, String, u16) {
    let (tls, rest) = if let Some(r) = url.strip_prefix("wss://") {
        (true, r)
    } else if let Some(r) = url.strip_prefix("ws://") {
        (false, r)
    } else {
        (false, url)
    };
    let authority = rest.split('/').next().unwrap_or("");
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    if let Some(stripped) = authority.strip_prefix('[') {
        if let Some((h, tail)) = stripped.split_once(']') {
            let port = tail
                .strip_prefix(':')
                .and_then(|v| v.parse().ok())
                .unwrap_or(if tls { 443 } else { 80 });
            return (tls, h.to_string(), port);
        }
    }
    match authority.rsplit_once(':') {
        Some((h, v)) if v.parse::<u16>().is_ok() => (tls, h.to_string(), v.parse().unwrap()),
        _ => (tls, authority.to_string(), if tls { 443 } else { 80 }),
    }
}

/// Open a TCP tunnel through the proxy with HTTP CONNECT. The response
/// headers are read byte-by-byte so no tunneled bytes are consumed.
fn connect_via_proxy(proxy: &Proxy, host: &str, port: u16) -> Result<TcpStream, String> {
    let addrs: Vec<_> = (proxy.host.as_str(), proxy.port)
        .to_socket_addrs()
        .map_err(|e| format!("proxy resolve failed: {e}"))?
        .collect();
    let mut stream = None;
    let mut last_err = String::new();
    for addr in &addrs {
        match TcpStream::connect_timeout(addr, Duration::from_secs(10)) {
            Ok(s) => {
                stream = Some(s);
                break;
            }
            Err(e) => last_err = e.to_string(),
        }
    }
    let mut stream = stream.ok_or_else(|| format!("proxy connect failed: {last_err}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let authority = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let mut req = format!(
        "CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\nProxy-Connection: Keep-Alive\r\n"
    );
    if let Some(auth) = &proxy.auth {
        req.push_str(&format!("Proxy-Authorization: Basic {auth}\r\n"));
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("proxy CONNECT write failed: {e}"))?;
    // read status line + headers, byte by byte, capped
    let mut head = Vec::with_capacity(512);
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") && !head.ends_with(b"\n\n") {
        match stream.read(&mut byte) {
            Ok(0) => return Err("proxy closed during CONNECT".into()),
            Ok(_) => head.push(byte[0]),
            Err(e) => return Err(format!("proxy CONNECT read failed: {e}")),
        }
        if head.len() > 16 * 1024 {
            return Err("proxy CONNECT response too large".into());
        }
    }
    let status_line = String::from_utf8_lossy(&head)
        .lines()
        .next()
        .unwrap_or("")
        .to_string();
    let code: u32 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if code != 200 {
        return Err(format!("proxy CONNECT rejected: {status_line}"));
    }
    Ok(stream)
}

fn requested_report_interval(message: &serde_json::Value, local: u64) -> Option<u64> {
    match message.get("seconds")? {
        serde_json::Value::Null => Some(local),
        seconds => seconds.as_u64().filter(|n| matches!(*n, 2 | 5)),
    }
}

fn run_session(
    cfg: &Config, sampler: &mut Sampler, term: &mut TermState,
    plugin_guard: &mut plugins::Guard, removal: &mut uninstall::Guard,
) -> Result<(), String> {
    let url = agent_ws_url(&cfg.server);
    let host = url
        .split("://")
        .nth(1)
        .unwrap_or("")
        .split('/')
        .next()
        .unwrap_or("")
        .to_string();
    let request = tungstenite::http::Request::builder()
        .uri(&url)
        .header("Host", host)
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header(
            "Sec-WebSocket-Key",
            tungstenite::handshake::client::generate_key(),
        )
        .header("Authorization", format!("Bearer {}", cfg.token))
        .header("X-Server-Id", cfg.id.as_str())
        .body(())
        .map_err(|e| format!("bad request: {e}"))?;
    let (tls, target_host, target_port) = target_host_port(&url);
    let (ws, _resp) = match proxy_for(tls, &target_host, target_port)? {
        Some(proxy) => {
            log(&format!(
                "connecting via HTTP proxy {}:{}",
                proxy.host, proxy.port
            ));
            let tunnel = connect_via_proxy(&proxy, &target_host, target_port)?;
            let _ = tunnel.set_nodelay(true);
            client_tls(request, tunnel)
                .map_err(|e| format!("connect failed (via proxy): {e}"))?
        }
        None => connect(request).map_err(|e| format!("connect failed: {e}"))?,
    };
    log(&format!("connected to {}", cfg.server));
    let mut ws = Ws::new(ws).map_err(|e| format!("configure socket: {e}"))?;

    let mut runner = plugins::Runner::new(&url);
    let mut greeting = serde_json::to_value(hello(term.session_ids(), cfg.interval)).unwrap();
    runner.advertise(&mut greeting);
    let allow_uninstall = uninstall::authorized(cfg).is_some();
    if allow_uninstall {
        greeting["uninstall_v1"] = true.into();
    }
    let hello_json = greeting.to_string();
    ws.send(Message::Text(hello_json.into()))
        .map_err(|e| format!("send hello failed: {e}"))?;

    // The panel override lives for this connection only. Changing it keeps the
    // last sample as the reference, so a repeated command never delays a sample.
    let mut demand = reporting::Reporting::default();
    let mut report_interval = cfg.interval;
    let mut last_metrics: Option<Instant> = None;
    // RTT probe: ping every 30s (first one shortly after connect so the
    // panel shows latency within one metrics interval), pong reply gives
    // latency_ms reported in metrics. 2 tiny frames / 30s keeps DO
    // hibernation billing negligible.
    let mut latency_ms: Option<f64> = None;
    let mut ping_sent_at: Option<Instant> = None;
    let mut next_ping = Instant::now() + Duration::from_millis(300);
    // Keepalive / dead-connection watchdog. Two independent probes:
    //  1. WebSocket protocol Ping every ws_ping_secs (default 20s). The
    //     Cloudflare runtime answers protocol pings with Pong itself,
    //     without waking the hibernated Durable Object.
    //  2. Application text ping {"type":"ping"} every 30s (below), which
    //     the server answers via setWebSocketAutoResponse (exact-string
    //     match, also without waking the DO) and which doubles as the
    //     latency probe. This keeps latency measurement independent of
    //     demand even if a middlebox drops protocol pings.
    // Any inbound frame (Pong, text, terminal input) refreshes
    // last_inbound; dead_after_secs (default 60s = 3 missed protocol
    // pongs) with nothing inbound means a half-open connection: drop it
    // and reconnect instead of waiting for TCP timeouts. Terminal
    // sessions live outside the session loop and survive the reconnect.
    let mut last_inbound = Instant::now();
    let mut next_ws_ping = Instant::now() + Duration::from_secs(cfg.ws_ping_secs);

    let result = loop {
        if ws.blocked() && ws.flush().is_err() {
            break Err("flush websocket failed".into());
        }
        if last_inbound.elapsed() >= Duration::from_secs(cfg.dead_after_secs) {
            break Err(format!(
                "no inbound traffic for {}s (dead connection), reconnecting",
                cfg.dead_after_secs
            ));
        }
        let ping_due = Instant::now() >= next_ws_ping;
        if ping_due {
            if ws.send(Message::Ping(Vec::new().into())).is_err() {
                break Err("send websocket ping failed".into());
            }
            next_ws_ping = Instant::now() + Duration::from_secs(cfg.ws_ping_secs);
        }
        if let Err(e) = service_terminals(term, Some(&mut ws)) {
            break Err(e);
        }
        expire_idle_sessions(term, Some(&mut ws))?;

        if let Some(reply) = runner.poll() {
            ws.send(Message::Text(reply.to_string().into()))
                .map_err(|_| "send plugin update failed")?;
        }

        // RTT probe (see above); a pong overdue by >15s means the last
        // measurement is stale, so stop reporting it. The payload is the
        // exact string the server registered with
        // setWebSocketAutoResponse, so the pong comes from the runtime
        // without waking the DO; older servers answer it in their
        // message handler with the same {"type":"pong"} shape.
        if Instant::now() >= next_ping {
            if ws.send(Message::Text(r#"{"type":"ping"}"#.into())).is_err() {
                break Err("send ping failed".into());
            }
            ping_sent_at = Some(Instant::now());
            next_ping = Instant::now() + Duration::from_secs(30);
        }
        if ping_sent_at.map(|t| t.elapsed() > Duration::from_secs(15)).unwrap_or(false) {
            latency_ms = None;
        }

        // metrics
        let busy = !term.sessions.is_empty() || runner.busy();
        let sampled_at = Instant::now();
        if last_metrics.is_none_or(|last| demand.wait(sampled_at, last, report_interval, busy).is_zero()) {
            let m = sampler.collect(latency_ms);
            if demand.publish(sampled_at, busy, &m) {
                let json = serde_json::to_string(&m).unwrap();
                if ws.send(Message::Text(json.into())).is_err() {
                    break Err("send metrics failed".into());
                }
            } else if !ping_due {
                // Retain the former write cadence on a silent/half-open link.
                // Protocol Ping is answered by the edge without waking the Hub.
                if ws.send(Message::Ping(Vec::new().into())).is_err() {
                    break Err("send idle ping failed".into());
                }
            }
            last_metrics = Some(sampled_at);
        }

        // Read first: both TLS and the WebSocket parser may have already
        // buffered more messages without any remaining TCP readability.
        let inbound = ws.read();
        if inbound.is_ok() {
            last_inbound = Instant::now();
        }
        match inbound {
            Ok(Message::Text(text)) => {
                let v: serde_json::Value =
                    serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
                let sid = v.get("session_id").and_then(|t| t.as_str()).unwrap_or("").to_string();
                let cols = v.get("cols").and_then(|c| c.as_u64()).unwrap_or(120) as u16;
                let rows = v.get("rows").and_then(|r| r.as_u64()).unwrap_or(32) as u16;
                // Attach may omit size when the browser pane is hidden; in
                // that case keep the PTY's existing winsize untouched.
                let has_size = v.get("cols").and_then(|c| c.as_u64()).map(|c| c > 0).unwrap_or(false)
                    && v.get("rows").and_then(|r| r.as_u64()).map(|r| r > 0).unwrap_or(false);
                match v.get("type").and_then(|t| t.as_str()) {
                    Some("metric_demand") => demand.configure(&v),
                    Some("set_report_interval") => {
                        if let Some(seconds) = requested_report_interval(&v, cfg.interval) {
                            report_interval = seconds;
                            let ack = serde_json::json!({"type":"report_interval","seconds":seconds});
                            if ws.send(Message::Text(ack.to_string().into())).is_err() {
                                break Err("send report interval failed".into());
                            }
                        }
                    }
                    Some("ping") => {
                        if ws.send(Message::Text(r#"{"type":"pong"}"#.into())).is_err() {
                            break Err("send pong failed".into());
                        }
                    }
                    Some("pong") => {
                        if let Some(sent) = ping_sent_at.take() {
                            let ms = sent.elapsed().as_secs_f64() * 1000.0;
                            latency_ms = Some((ms * 10.0).round() / 10.0);
                        }
                    }
                    Some("agent_uninstall") => {
                        let occupied = !term.sessions.is_empty() || runner.busy();
                        if let Some(reply) = removal.handle(text.as_bytes(), cfg, occupied, allow_uninstall) {
                            ws.send(Message::Text(reply.to_string().into()))
                                .map_err(|_| "send uninstall acknowledgement failed")?;
                        }
                    }
                    Some("plugin_run" | "plugin_cancel" | "plugin_manage") => {
                        plugin_guard.uninstalling = removal.busy();
                        if let Some(reply) = runner.handle_wire(text.as_bytes(), plugin_guard) {
                            ws.send(Message::Text(reply.to_string().into()))
                                .map_err(|_| "send plugin reply failed")?;
                        }
                    }
                    Some("term_open") => {
                        if !valid_session_id(&sid) {
                            send_term_error(&mut ws, &sid, "invalid session_id")?;
                        } else if removal.busy() {
                            send_term_error(&mut ws, &sid, "uninstall pending")?;
                        } else if term.sessions.contains_key(&sid) {
                            // duplicate open: keep the live shell, just resize
                            if let Some(sess) = term.sessions.get(&sid) {
                                set_winsize(sess.pty.master.as_raw_fd(), cols.max(1), rows.max(1));
                            }
                        } else if term.sessions.len() >= MAX_TERM_SESSIONS {
                            send_term_error(&mut ws, &sid, "terminal session limit reached for this server (max 4)")?;
                        } else {
                            match open_pty(cols.max(1), rows.max(1)) {
                                Ok(pty) => {
                                    log(&format!("terminal {sid} opened ({}x{})", cols, rows));
                                    term.sessions.insert(sid, TermSession {
                                        pty,
                                        buffer: VecDeque::new(),
                                        last_activity: Instant::now(),
                                    });
                                }
                                Err(e) => {
                                    log(&format!("terminal {sid} open failed: {e}"));
                                    send_term_error(&mut ws, &sid, "failed to open terminal")?;
                                }
                            }
                        }
                    }
                    Some("term_attach") => {
                        let attach_id = v.get("attach_id").and_then(|t| t.as_str()).unwrap_or("").to_string();
                        match term.sessions.get_mut(&sid) {
                            Some(sess) => {
                                if has_size {
                                    set_winsize(sess.pty.master.as_raw_fd(), cols.max(1), rows.max(1));
                                }
                                sess.last_activity = Instant::now();
                                // replay payload: [attach_id_len][attach_id][buffered output]
                                let mut payload = Vec::with_capacity(1 + attach_id.len() + sess.buffer.len());
                                payload.push(attach_id.len().min(255) as u8);
                                payload.extend_from_slice(attach_id.as_bytes());
                                payload.extend(sess.buffer.iter());
                                let frame = encode_frame(&sid, FRAME_FLAG_REPLAY, &payload);
                                if ws.send(Message::Binary(frame.into())).is_err() {
                                    break Err("send terminal replay failed".into());
                                }
                                let msg = serde_json::json!({
                                    "type": "term_attached", "session_id": sid, "attach_id": attach_id
                                });
                                ws.send(Message::Text(msg.to_string().into()))
                                    .map_err(|_| "send terminal attach failed")?;
                            }
                            None => send_term_error(&mut ws, &sid, "terminal session not found")?,
                        }
                    }
                    Some("term_resize") => {
                        if let Some(sess) = term.sessions.get(&sid) {
                            set_winsize(sess.pty.master.as_raw_fd(), cols.max(1), rows.max(1));
                        }
                    }
                    Some("term_close") => {
                        if let Some(sess) = term.sessions.remove(&sid) {
                            log(&format!("terminal {sid} closed by server"));
                            sess.pty.close();
                        }
                    }
                    Some("term_close_all") => {
                        if !term.sessions.is_empty() {
                            log(&format!("closing all {} terminal session(s)", term.sessions.len()));
                            for (_, sess) in term.sessions.drain() {
                                sess.pty.close();
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Message::Binary(data)) => {
                if let Some((_flags, sid, payload)) = decode_frame(&data) {
                    if let Some(sess) = term.sessions.get_mut(&sid) {
                        sess.last_activity = Instant::now();
                        if !sess.pty.input.enqueue(payload) {
                            // A term_error would destroy the entire remote session.
                            // Reject the whole incoming frame, never a partial command.
                            let warning = b"\r\n[FeatherProbe] Terminal input buffer full; input frame rejected.\r\n";
                            ws.send(Message::Binary(encode_frame(&sid, 0, warning).into()))
                                .map_err(|_| "send terminal input warning failed")?;
                        }
                    }
                }
            }
            Ok(Message::Ping(_)) => {
                // tungstenite enqueues the protocol Pong on read.
                ws.flush().map_err(|_| "flush pong failed")?;
            }
            Ok(Message::Pong(_)) => {}
            Ok(Message::Close(_)) => break Err("server closed connection".into()),
            Ok(_) => {}
            Err(tungstenite::Error::Io(ref e)) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(tungstenite::Error::Io(ref e)) if e.kind() == io::ErrorKind::WouldBlock => {
                let now = Instant::now();
                let next_metrics = demand.wait(now, last_metrics.unwrap(), report_interval, busy);
                let watchdog = Duration::from_secs(cfg.dead_after_secs)
                    .saturating_sub(last_inbound.elapsed());
                let wait = next_metrics.min(watchdog)
                    .min(next_ws_ping.saturating_duration_since(now))
                    .min(next_ping.saturating_duration_since(now))
                    .min(runner.wait_time(now));
                term.wait(Some(&ws), wait).map_err(|e| format!("socket poll failed: {e}"))?;
            }
            Err(e) => break Err(format!("read failed: {e}")),
        }
    };

    // Terminal sessions intentionally survive WS drops; they are reaped by
    // manual close, shell exit, or the idle timeout (checked while
    // reconnecting too), and reconciled via hello on the next connect.
    ws.close();
    result
}

fn jitter_ms() -> u64 {
    // xorshift seeded from time+pid, no rand crate
    let mut x = (now_ms() ^ ((std::process::id() as u64) << 32)) | 1;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    x % 1000
}

fn main() {
    let cfg = match parse_config() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("error: {e}\n");
            print_help();
            std::process::exit(2);
        }
    };
    // rustls crypto provider (ring) for wss://
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    // ignore SIGPIPE: writes to a dead PTY/socket must not kill the agent
    unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };

    log(&format!(
        "FeatherProbe Agent {AGENT_VERSION} starting (server={}, id={}, interval={}s)",
        cfg.server, cfg.id, cfg.interval
    ));

    let mut sampler = Sampler::new();
    let mut term = TermState::new();
    plugins::recover_benchmark();
    let mut plugin_guard = plugins::Guard::default();
    let mut removal = uninstall::Guard::default();
    let mut backoff = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        match run_session(&cfg, &mut sampler, &mut term, &mut plugin_guard, &mut removal) {
            Ok(()) => log("session ended"),
            Err(e) => log(&format!("session error: {e}")),
        }
        // a session that stayed up a while resets the backoff
        if started.elapsed() > Duration::from_secs(60) {
            backoff = Duration::from_secs(1);
        }
        let sleep = backoff + Duration::from_millis(jitter_ms());
        log(&format!("reconnecting in {:.1}s", sleep.as_secs_f64()));
        // keep buffering terminal output (and expiring idle shells) while down
        let deadline = Instant::now() + sleep;
        while Instant::now() < deadline {
            let _ = service_terminals(&mut term, None);
            let _ = expire_idle_sessions(&mut term, None);
            if term.wait(None, deadline.saturating_duration_since(Instant::now())).is_err() {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
        backoff = (backoff * 2).min(Duration::from_secs(60));
    }
}

// keep `Read` import used on all feature combos
#[allow(dead_code)]
fn _unused(_: &dyn Read) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unavailable_cpu_and_psi_are_omitted_instead_of_zero() {
        let frame = serde_json::to_value(Metrics {
            mem_psi: Some(0.0),
            ..Default::default()
        }).unwrap();
        for name in ["cpu_pct", "iowait_pct", "steal_pct", "cpu_psi", "io_psi"] {
            assert!(frame.get(name).is_none());
        }
        assert_eq!(frame["mem_psi"], 0.0);
    }

    #[test]
    fn cpu_model_prefers_name_and_falls_back_to_arm_ids() {
        let arm = "CPU implementer\t: 0x61\nCPU part\t: 0x000\n";
        assert_eq!(
            cpu_model(arm),
            format!("{} (implementer 0x61, part 0x000)", std::env::consts::ARCH)
        );
        assert_eq!(cpu_model(&format!("{arm}model name : Example CPU")), "Example CPU");
    }

    #[test]
    fn report_interval_only_accepts_presets_or_explicit_reset() {
        use serde_json::json;

        let requested = |message| requested_report_interval(&message, 17);
        assert_eq!(requested(json!({"seconds":2})), Some(2));
        assert_eq!(requested(json!({"seconds":5})), Some(5));
        assert_eq!(requested(json!({"seconds":null})), Some(17));
        assert_eq!(requested(json!({})), None);
        for seconds in [json!(0), json!(-1), json!(3), json!(2.0), json!("5"), json!(true)] {
            assert_eq!(requested(json!({"seconds":seconds})), None);
        }
    }

    #[test]
    fn parse_proxy_variants() {
        let p = parse_proxy("http://127.0.0.1:3128").unwrap();
        assert_eq!((p.host.as_str(), p.port, p.auth.is_none()), ("127.0.0.1", 3128, true));
        let p = parse_proxy("http://user:p%40ss@proxy.example.com").unwrap();
        assert_eq!((p.host.as_str(), p.port), ("proxy.example.com", 8080));
        assert_eq!(p.auth.as_deref(), Some(base64_encode(b"user:p@ss").as_str()));
        let p = parse_proxy("proxy.example.com:8888").unwrap();
        assert_eq!(p.port, 8888);
        assert!(parse_proxy("socks5://127.0.0.1:1080").is_err());
        assert!(parse_proxy("https://127.0.0.1:8443").is_err());
    }

    #[test]
    fn replay_keeps_latest_bytes_without_growing_a_full_ring() {
        let mut buf = VecDeque::from(vec![b'a'; TERM_REPLAY_CAP]);
        let capacity = buf.capacity();
        for _ in 0..4 {
            append_replay(&mut buf, &vec![b'b'; TERM_REPLAY_CAP / 4]);
            assert_eq!(buf.capacity(), capacity);
        }
        assert_eq!(buf.len(), TERM_REPLAY_CAP);
        assert!(buf.iter().all(|v| *v == b'b'));
        append_replay(&mut buf, &vec![b'c'; TERM_REPLAY_CAP + 1]);
        assert!(buf.iter().eq(std::iter::repeat_n(&b'c', TERM_REPLAY_CAP)));
    }

    #[test]
    fn base64_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"user:pass"), "dXNlcjpwYXNz");
    }

    #[test]
    fn target_parsing() {
        assert_eq!(
            target_host_port("wss://featherprobe.example.workers.dev/ws/agent"),
            (true, "featherprobe.example.workers.dev".into(), 443)
        );
        assert_eq!(
            target_host_port("ws://127.0.0.1:8787/ws/agent"),
            (false, "127.0.0.1".into(), 8787)
        );
        assert_eq!(
            target_host_port("wss://[::1]:8443/ws/agent"),
            (true, "::1".into(), 8443)
        );
    }
}
