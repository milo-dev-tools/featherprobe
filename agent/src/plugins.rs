//! Signed plugin runner. Only IDs and bounded typed inputs cross the WSS boundary.
mod benchmark;
mod descriptor;
mod icmp;
mod mailcheck;
mod management;
mod netdiag;
mod regionspeed;
mod restrict;
mod ssh_summary;
mod tcproute;
mod trinet;
pub(crate) use benchmark::recover as recover_benchmark;
use descriptor::Descriptor;
use management::install::{self, generic};

use ring::digest::{Context, SHA256};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::os::unix::{
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawFd,
    process::CommandExt,
};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const PATH: &str = "/usr/local/libexec/featherprobe/featherprobe-media";
const ID: &str = "featherprobe-media";
const VERSION: &str = "0.1.0";
const SERVICES: &[&str] = &[
    "netflix",
    "disneyplus",
    "youtube_premium",
    "prime_video",
    "hbo_max",
    "spotify",
    "tiktok",
    "chatgpt",
    "claude",
    "gemini",
];
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    ip: String,
    services: Vec<String>,
    timeout: u64,
    jobs: u64,
}

impl Params {
    fn budget(&self) -> Result<u64> {
        let n = self.services.len();
        if !(1..=3).contains(&self.jobs)
            || !(1..=15).contains(&self.timeout)
            || !matches!(self.ip.as_str(), "4" | "6" | "both")
            || !(1..=SERVICES.len()).contains(&n)
            || self
                .services
                .iter()
                .enumerate()
                .any(|(i, s)| !SERVICES.contains(&s.as_str()) || self.services[..i].contains(s))
        {
            return Err("invalid_params");
        }
        let count = n as u64 * if self.ip == "both" { 2 } else { 1 };
        Ok(count.div_ceil(self.jobs) * self.timeout + 15)
    }
}

struct Verified {
    file: File,
    version: String,
    hash: String,
}

// Re-hash for the inventory only after a change. Management and execution
// always verify an open descriptor again regardless of this display cache.
#[derive(PartialEq, Eq, Default)]
struct Installed {
    stamp: Option<(u64, u64, i64, i64)>,
    enabled: bool,
    version: String,
}
impl Installed {
    fn check(&mut self) {
        let stat = fs::symlink_metadata(PATH).ok().filter(|m| m.is_file());
        let stamp = stat
            .as_ref()
            .map(|m| (m.dev(), m.ino(), m.ctime(), m.ctime_nsec()));
        if self.stamp == stamp {
            return;
        }
        self.stamp = stamp;
        self.enabled = stat.is_some_and(|m| m.mode() & 1 != 0);
        self.version = if stamp.is_some() {
            verified_file(false).map(|v| v.version).unwrap_or_default()
        } else {
            String::new()
        };
    }
}

fn verified_file(enabled: bool) -> Result<Verified> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(PATH)
        .map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                "not_installed"
            } else {
                "policy_denied"
            }
        })?;
    verify_media(file, enabled)
}

fn file_hash(file: &mut File) -> Result<String> {
    let m = file.metadata().map_err(|_| "policy_denied")?;
    if !m.is_file()
        || m.uid() != 0
        || m.mode() & 0o6022 != 0
        || m.len() > install::MAX_BYTES
        || m.nlink() != 1
    {
        return Err("policy_denied");
    }
    let mut digest = Context::new(&SHA256);
    let mut buf = [0; 16384];
    loop {
        let n = file.read(&mut buf).map_err(|_| "policy_denied")?;
        if n == 0 {
            break;
        }
        digest.update(&buf[..n]);
    }
    let hash: String = digest
        .finish()
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    Ok(hash)
}

fn verify_media(mut file: File, require_enabled: bool) -> Result<Verified> {
    let m = file.metadata().map_err(|_| "policy_denied")?;
    let hash = file_hash(&mut file)?;
    if require_enabled && m.mode() & 1 == 0 {
        return Err("disabled");
    }
    // Legacy 0.1.0 was installed by hand and has no signed receipt.
    let pin = match std::env::consts::ARCH {
        "aarch64" => "a0f41629a36f00c8bc8406ebfd6600c82af353d5d075b9b8e818c2166288f3f3",
        "x86_64" => "d1ea53f4ebafd22077733fe736f39ba8ce2e1a80995b6bad26b38e1e01da2be7",
        _ => return Err("unsupported_arch"),
    };
    let version = if hash == pin {
        VERSION.to_string()
    } else {
        install::signed_version(&hash, m.len()).map_err(|_| "unsupported_version")?
    };
    Ok(Verified {
        file,
        version,
        hash,
    })
}

// Only async-signal-safe system calls between fork and exec. In particular
// don't pass open PTYs, the agent socket or the agent's environment to a plugin.
fn isolate(memory_mib: u64) -> io::Result<()> {
    unsafe {
        let limit = libc::rlimit {
            rlim_cur: memory_mib * 1024 * 1024,
            rlim_max: memory_mib * 1024 * 1024,
        };
        if libc::syscall(
            libc::SYS_close_range,
            3u32,
            u32::MAX,
            libc::CLOSE_RANGE_CLOEXEC,
        ) != 0
            || libc::setrlimit(libc::RLIMIT_AS, &limit) != 0
            || libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
            || (libc::geteuid() == 0
                && (libc::setgroups(0, std::ptr::null()) != 0
                    || libc::setgid(65534) != 0
                    || libc::setuid(65534) != 0))
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn nonblocking(fd: &impl AsRawFd) -> Result<()> {
    if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) } < 0 {
        Err("plugin_failed")
    } else {
        Ok(())
    }
}
fn drain(pipe: &mut impl Read, data: &mut Vec<u8>, limit: usize) -> Result<()> {
    let mut buf = [0; 4096];
    loop {
        match pipe.read(&mut buf) {
            Ok(0) => return Ok(()),
            Ok(n) if data.len() + n <= limit => data.extend_from_slice(&buf[..n]),
            Ok(_) => return Err("output_limit"),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(()),
            Err(_) => return Err("plugin_failed"),
        }
    }
}

enum Input {
    Icmp(icmp::Plan),
    TcpRoute(tcproute::Plan),
    Benchmark(benchmark::Permit),
}

enum JobKind {
    Media,
    Generic(Descriptor, Value),
    SshSummary,
}

struct Job {
    id: String,
    child: Child,
    version: String,
    deadline: Instant,
    out: Vec<u8>,
    err: Vec<u8>,
    reaped: bool,
    kind: JobKind,
    broker: Option<icmp::Broker>,
    tcp_route: Option<tcproute::Broker>,
    // Keep the local lock until the child has exited, including cancellation.
    _community_lock: Option<File>,
}
impl Job {
    fn start(id: &str, v: &Value, guard: &mut Guard, managed: bool) -> Result<Self> {
        if v["plugin"] != ID {
            let plugin = v["plugin"]
                .as_str()
                .filter(|s| descriptor::valid_id(s))
                .ok_or("unsupported_version")?;
            let needs_grant = benchmark::requires_confirmation(plugin);
            if !v.as_object().is_some_and(|obj| {
                obj.len() == 8 + usize::from(needs_grant)
                    && obj.keys().all(|k| {
                        matches!(
                            k.as_str(),
                            "type"
                                | "protocol_version"
                                | "run_id"
                                | "plugin"
                                | "version"
                                | "params"
                                | "timeout_sec"
                                | "descriptor_sha256"
                        ) || (k == "benchmark" && needs_grant)
                    })
            }) {
                return Err("invalid_params");
            }
            let (file, desc) = generic::executable(v)?;
            let seconds = desc.limit("timeout_sec");
            if v["timeout_sec"] != seconds {
                return Err("invalid_params");
            }
            let (args, params) = desc.arguments(&v["params"])?;
            let now = Instant::now();
            guard.cooldowns.retain(|_, until| *until > now);
            let community = regionspeed::community_download(v, &params);
            if !community && guard.cooldowns.contains_key(plugin) {
                return Err("rate_limited");
            }
            let until = now + Duration::from_secs(desc.limit("min_interval_sec"));
            let version = desc.version().to_owned();
            let plan = if needs_grant {
                Some(Input::Benchmark(benchmark::prepare(v, &params)?))
            } else if desc.id() == tcproute::ID {
                Some(Input::TcpRoute(tcproute::Plan::for_job(
                    &desc,
                    &v["descriptor_sha256"],
                    &params,
                    managed,
                )?))
            } else {
                icmp::Plan::for_job(&desc, &v["descriptor_sha256"], &params, managed)?
                    .map(Input::Icmp)
            };
            let job = Self::spawn(
                id,
                file,
                version,
                args,
                seconds,
                JobKind::Generic(desc, params),
                plan,
            )?;
            if !community {
                guard.cooldowns.insert(plugin.to_owned(), until);
            }
            return Ok(job);
        }
        if guard.last_start.is_some_and(|t| t.elapsed().as_secs() < 60) {
            return Err("rate_limited");
        }
        if !v["version"].is_string() || v.get("descriptor_sha256").is_some() {
            return Err("unsupported_version");
        }
        let params: Params =
            serde_json::from_value(v["params"].clone()).map_err(|_| "invalid_params")?;
        let budget = params.budget()?;
        let seconds = v["timeout_sec"]
            .as_u64()
            .filter(|t| (1..=budget).contains(t))
            .ok_or("invalid_params")?;
        // Execute the exact inode that was checked, even during a package update.
        let verified = verified_file(true)?;
        if v["version"] != verified.version {
            return Err("unsupported_version");
        }
        let args = vec![
            "--json".into(),
            "--ip".into(),
            params.ip,
            "--services".into(),
            params.services.join(","),
            "--timeout".into(),
            params.timeout.to_string(),
            "--jobs".into(),
            params.jobs.to_string(),
        ];
        let job = Self::spawn(
            id,
            verified.file,
            verified.version,
            args,
            seconds,
            JobKind::Media,
            None,
        )?;
        guard.last_start = Some(Instant::now());
        Ok(job)
    }

    fn spawn(
        id: &str,
        file: File,
        version: String,
        args: Vec<String>,
        seconds: u64,
        kind: JobKind,
        mut plan: Option<Input>,
    ) -> Result<Self> {
        let mut cmd = Command::new(format!("/proc/self/fd/{}", file.as_raw_fd()));
        cmd.args(args)
            .current_dir("/")
            .env_clear()
            // DNS lookups can outlive a request timeout. Keep all 20 possible
            // resolver stacks plus the worker threads inside the 40 MiB AS cap.
            .env("RUST_MIN_STACK", "786432")
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (memory_mib, network) = match &kind {
            JobKind::Media => (40, None),
            JobKind::Generic(d, params) => {
                if d.id() == regionspeed::ID && matches!(plan, Some(Input::Benchmark(_))) {
                    regionspeed::configure(&mut cmd, params);
                }
                let network = if matches!(plan, Some(Input::Icmp(_))) {
                    // Delegated ping passes rows, never an open socket.
                    cmd.env("FEATHERPROBE_ICMP_INPUT", "1").stdin(Stdio::piped());
                    restrict::Network::None
                } else if matches!(plan, Some(Input::TcpRoute(_))) {
                    cmd.env("FEATHERPROBE_TCP_ROUTE_INPUT", "1")
                        .stdin(Stdio::piped());
                    restrict::Network::None
                } else {
                    d.network_for(params)
                };
                (d.limit("memory_mib"), Some(network))
            }
            JobKind::SshSummary => {
                // Only the separately pinned collector gets this descriptor.
                cmd.stdin(ssh_summary::log_file()?);
                (8, Some(restrict::Network::None))
            }
        };
        let mut community_lock = None;
        let (mut filter, benchmark) = if let Some(Input::Benchmark(permit)) = &mut plan {
            community_lock = permit.community_lock.take();
            if let Some(scratch) = permit.file.take() {
                cmd.env("FEATHERPROBE_BENCHMARK_FD", "0").stdin(scratch);
            }
            (
                Some(restrict::Filter::benchmark(
                    permit.allow_network,
                    permit.cpu_threads,
                )),
                Some((std::process::id() as i32, permit.bytes, permit.cpu_threads)),
            )
        } else {
            (network.map(restrict::Filter::new), None)
        };
        unsafe {
            cmd.pre_exec(move || {
                isolate(memory_mib)?;
                if let Some((parent, bytes, threads)) = benchmark {
                    benchmark::limit_threads(threads)?;
                    // Set the death signal after setuid (which clears it).
                    // A dying agent cannot orphan a CPU- or disk-heavy child.
                    let limit = libc::rlimit {
                        rlim_cur: bytes,
                        rlim_max: bytes,
                    };
                    if libc::setrlimit(libc::RLIMIT_FSIZE, &limit) != 0
                        || libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0
                        || libc::getppid() != parent
                    {
                        return Err(io::Error::from_raw_os_error(libc::EPERM));
                    }
                }
                if let Some(rules) = &mut filter {
                    rules.apply()?;
                }
                Ok(())
            });
        }
        let child = cmd.spawn().map_err(|_| "policy_denied")?;
        let mut job = Self {
            id: id.to_owned(),
            child,
            version,
            kind,
            deadline: Instant::now() + Duration::from_secs(seconds),
            out: vec![],
            err: vec![],
            reaped: false,
            broker: None,
            tcp_route: None,
            _community_lock: community_lock,
        };
        nonblocking(job.child.stdout.as_ref().unwrap())?;
        nonblocking(job.child.stderr.as_ref().unwrap())?;
        if let Some(Input::Icmp(plan)) = plan {
            let pipe = job.child.stdin.take().ok_or("plugin_failed")?;
            job.broker = Some(plan.start(pipe, job.deadline)?);
        } else if let Some(Input::TcpRoute(plan)) = plan {
            let pipe = job.child.stdin.take().ok_or("plugin_failed")?;
            job.tcp_route = Some(plan.start(pipe, job.deadline)?);
        }
        Ok(job)
    }
    fn read(&mut self) -> Result<()> {
        let (out, err) = match &self.kind {
            JobKind::Media => (65536, 4096),
            JobKind::Generic(d, _) => (
                d.limit("stdout_bytes") as usize,
                d.limit("stderr_bytes") as usize,
            ),
            JobKind::SshSummary => (256, 0),
        };
        drain(self.child.stdout.as_mut().unwrap(), &mut self.out, out)?;
        drain(self.child.stderr.as_mut().unwrap(), &mut self.err, err)
    }
    fn poll(&mut self) -> Result<Option<Value>> {
        if Instant::now() >= self.deadline {
            return Err("timeout");
        }
        if let Some(broker) = &mut self.broker {
            if broker.poll()? {
                self.broker = None; // Deliver EOF to the sandboxed reader.
            }
        }
        if let Some(broker) = &mut self.tcp_route {
            broker.poll()?;
        }
        self.read()?;
        let Some(status) = self.child.try_wait().map_err(|_| "plugin_failed")? else {
            return Ok(None);
        };
        self.reaped = true;
        // A child that exits early must not leave helpers holding a pipe.
        unsafe {
            libc::kill(-(self.child.id() as i32), libc::SIGKILL);
        }
        if matches!(self.kind, JobKind::SshSummary) && status.code() == Some(3) {
            return Err("unavailable");
        }
        if matches!(self.kind, JobKind::Generic(..)) && status.code() == Some(2) {
            return Err("invalid_params");
        }
        if !status.success() {
            return Err("plugin_failed");
        }
        self.read()?;
        match &self.kind {
            JobKind::Generic(desc, params) => {
                let report = desc.report(&self.out, params)?;
                if desc.id() == tcproute::ID
                    && !self
                        .tcp_route
                        .as_ref()
                        .is_some_and(|b| b.matches(&report["results"]))
                {
                    return Err("invalid_report");
                }
                return Ok(Some(report));
            }
            JobKind::SshSummary => return ssh_summary::report(&self.out).map(Some),
            JobKind::Media => {}
        }
        let report: Value = serde_json::from_slice(&self.out).map_err(|_| "invalid_report")?;
        if report["plugin"] != ID
            || report["version"] != self.version
            || report["schema_version"] != 1
            || !report["results"].is_array()
        {
            return Err("invalid_report");
        }
        Ok(Some(report))
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        self.broker.take();
        self.tcp_route.take();
        if !self.reaped {
            unsafe {
                libc::kill(-(self.child.id() as i32), libc::SIGKILL);
            }
            let _ = self.child.wait();
        }
    }
}

fn error(id: &str, code: &str) -> Value {
    json!({"type":"plugin_error","protocol_version":1,"run_id":id,"code":code,"message":code})
}

// Process-level limits survive a reconnect. Dropping a Runner still stops
// its child immediately when that particular WebSocket is lost.
#[derive(Default)]
pub struct Guard {
    pub(super) uninstalling: bool,
    last_start: Option<Instant>,
    cooldowns: std::collections::HashMap<String, Instant>,
    recent_changes: VecDeque<String>,
}

impl Guard {
    fn record_change(&mut self, request_id: &str) -> Result<()> {
        if self.recent_changes.iter().any(|old| old == request_id) {
            return Err("rate_limited");
        }
        if self.recent_changes.len() >= 512 {
            self.recent_changes.pop_front();
        }
        self.recent_changes.push_back(request_id.to_string());
        Ok(())
    }
}

pub struct Runner {
    active: Option<Job>,
    check_at: Instant,
    installed: Installed,
    generic: generic::Inventory,
    ssh: ssh_summary::Policy,
    collector: Option<Box<install::collector::Change>>,
    inventory_due: bool,
    benchmark: bool,
    install_authorized: bool,
    download: Option<install::Download>,
    manageable: bool,
    seen: HashSet<String>,
}
impl Runner {
    pub fn new(url: &str) -> Self {
        let mut installed = Installed::default();
        installed.check();
        let mut generic = generic::Inventory::default();
        generic.refresh();
        let install_authorized = crate::setting(&["PLUGIN_INSTALL"]).as_deref() == Some("1")
            && install::secure_panel(url)
            && management::can_install();
        Self {
            active: None,
            check_at: Instant::now() + Duration::from_secs(10),
            installed,
            generic,
            ssh: ssh_summary::Policy::new(url, install_authorized),
            collector: None,
            inventory_due: false,
            benchmark: install::secure_panel(url) && unsafe { libc::geteuid() } == 0,
            manageable: management::authorized(),
            install_authorized,
            download: None,
            seen: HashSet::new(),
        }
    }

    pub fn advertise(&self, msg: &mut Value) {
        let mut capabilities = vec!["plugins_v1", "report_interval_v1", "plugin_generic_v1", "adaptive_metrics_v1"];
        if self.manageable || self.install_authorized {
            capabilities.push("plugin_manage_v1");
        }
        if self.install_authorized {
            capabilities.push("plugin_install_v1");
        }
        if self.benchmark {
            capabilities.push("plugin_benchmark_v1");
            capabilities.push("plugin_regionspeed_pool_v1");
        }
        self.ssh.advertise(&mut capabilities);
        msg["capabilities"] = json!(capabilities);
        let mut entries = vec![];
        if self.installed.stamp.is_some() {
            entries.push(json!({"id":ID,"version":self.installed.version,"schema_version":1,"enabled":self.installed.enabled}));
        }
        entries.extend(self.generic.entries());
        msg["plugins"] = Value::Array(entries);
    }

    fn refresh(&mut self) -> bool {
        let before = (self.installed.stamp, self.manageable);
        self.installed.check();
        self.manageable = management::authorized();
        let ssh_changed = self.ssh.refresh();
        self.generic.refresh() || ssh_changed || before != (self.installed.stamp, self.manageable)
    }

    pub fn busy(&self) -> bool {
        self.active.is_some() || self.download.is_some() || self.collector.is_some()
    }

    pub fn handle_wire(&mut self, bytes: &[u8], guard: &mut Guard) -> Option<Value> {
        if bytes.len() > 8192 {
            return None;
        }
        let v = descriptor::parse(bytes).ok()?;
        self.handle(&v, guard)
    }

    fn handle(&mut self, v: &Value, guard: &mut Guard) -> Option<Value> {
        if v["type"] == "plugin_manage" {
            let mut reply = management::handle(
                v,
                guard,
                guard.uninstalling || self.busy(),
                self.install_authorized,
                &mut self.download,
            )?;
            self.refresh();
            self.advertise(&mut reply);
            return Some(reply);
        }
        let id = v["run_id"]
            .as_str()
            .filter(|s| super::valid_session_id(s))?;
        if v["protocol_version"] != 1 {
            return Some(error(id, "unsupported_version"));
        }
        if v["type"] == "plugin_cancel" {
            if self.active.as_ref().is_some_and(|j| j.id == id) {
                self.active = None;
                return Some(error(id, "cancelled"));
            }
            return None;
        }
        if self.seen.contains(id) {
            return None;
        }
        // Bound the connection replay ledger even if a hub continuously
        // schedules jobs. An ordinary monitoring connection allocates none.
        if self.seen.len() >= 4096 {
            return Some(error(id, "rate_limited"));
        }
        if guard.uninstalling || self.busy() {
            return Some(error(id, "busy"));
        }
        if v["type"] != "plugin_run" {
            return Some(error(id, "invalid_params"));
        }
        if v["plugin"]
            .as_str()
            .is_some_and(benchmark::requires_confirmation)
        {
            if !self.benchmark {
                return Some(error(id, "policy_denied"));
            }
            if v.get("benchmark").is_none() {
                return Some(error(id, "confirmation_required"));
            }
        } else if v.get("benchmark").is_some() {
            return Some(error(id, "invalid_params"));
        }
        // A named action cannot fall through to a normal run, even on Media.
        if matches!(
            v["action"].as_str(),
            Some(ssh_summary::INSTALL | ssh_summary::REMOVE)
        ) {
            match self.ssh.change(id, v, guard) {
                Ok(change) => {
                    self.seen.insert(id.to_string());
                    self.collector = Some(Box::new(change));
                    return Some(
                        json!({"type":"plugin_started","protocol_version":1,"run_id":id,
                        "plugin":v["plugin"],"version":v["version"]}),
                    );
                }
                Err(code) => return Some(error(id, code)),
            }
        }
        let job = if v.get("action").is_some() {
            ssh_summary::start(&self.ssh, id, v, guard)
        } else {
            Job::start(id, v, guard, self.install_authorized)
        };
        match job {
            Ok(job) => {
                self.seen.insert(id.to_string());
                let version = job.version.clone();
                self.active = Some(job);
                Some(
                    json!({"type":"plugin_started","protocol_version":1,"run_id":id,"plugin":v["plugin"],"version":version}),
                )
            }
            Err(code) => Some(error(id, code)),
        }
    }

    /// Jobs and downloads still need their original 100 ms service cadence.
    /// Idle inventory scans should not require ten wakeups per second.
    pub fn wait_time(&self, now: Instant) -> Duration {
        if self.collector.is_some() {
            // poll() services an active collector before the inventory.
            return Duration::from_millis(100);
        }
        if self.inventory_due {
            return Duration::ZERO;
        }
        let inventory = self.check_at.saturating_duration_since(now);
        if self.active.is_some() || self.download.is_some() {
            inventory.min(Duration::from_millis(100))
        } else {
            inventory
        }
    }

    pub fn poll(&mut self) -> Option<Value> {
        if let Some(mut reply) = management::poll(&mut self.download) {
            self.refresh();
            self.advertise(&mut reply);
            return Some(reply);
        }
        if let Some(change) = self.collector.as_ref() {
            let result = change.poll()?;
            let msg = match result {
                Ok(action) => json!({"type":"plugin_result","protocol_version":1,
                    "run_id":change.id,"report":{"action":action}}),
                Err(code) => error(&change.id, code),
            };
            self.collector = None;
            // The current inventory generation must still be valid when the
            // Hub consumes the result. Send the new capabilities next.
            self.inventory_due = self.refresh() || result.is_ok();
            return Some(msg);
        }
        if self.inventory_due || Instant::now() >= self.check_at {
            self.check_at = Instant::now() + Duration::from_secs(10);
            if self.refresh() || self.inventory_due {
                self.inventory_due = false;
                let mut msg = json!({"type":"plugins_updated"});
                self.advertise(&mut msg);
                return Some(msg);
            }
        }
        let job = self.active.as_mut()?;
        let msg = match job.poll() {
            Ok(None) => return None,
            Err(code) => error(&job.id, code),
            Ok(Some(report)) => {
                json!({"type":"plugin_result","protocol_version":1,"run_id":job.id,"report":report})
            }
        };
        self.active = None;
        Some(msg)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validate_and_bound() {
        let mut p = Params {
            ip: "both".into(),
            services: SERVICES.iter().map(|s| s.to_string()).collect(),
            timeout: 15,
            jobs: 1,
        };
        assert_eq!(p.budget(), Ok(315));
        p.jobs = 0;
        assert!(p.budget().is_err());
        p.jobs = 3;
        p.services = vec!["netflix".into(), "netflix".into()];
        assert!(p.budget().is_err());
        p.services = vec!["--help".into()];
        assert!(p.budget().is_err());
        assert_eq!(
            drain(&mut &[0u8; 4097][..], &mut vec![], 4096),
            Err("output_limit")
        );
    }

    #[test]
    #[ignore = "requires the pinned, root-owned Linux Media release installed and enabled"]
    fn run_installed_media() {
        let mut runner = Runner::new("");
        let mut last = Guard::default();
        let mut request = json!({"type":"plugin_run","protocol_version":1,"run_id":"test-media-01",
            "plugin":ID,"version":VERSION,"timeout_sec":20,
            "params":{"services":SERVICES,"ip":"both","jobs":3,"timeout":1}});
        let reply = runner.handle(&request, &mut last).unwrap();
        assert_eq!(reply["type"], "plugin_started", "{reply}");
        assert!(runner.handle(&request, &mut last).is_none());
        loop {
            if let Some(reply) = runner.poll() {
                assert_eq!(reply["type"], "plugin_result", "{reply}");
                assert_eq!(reply["report"]["results"].as_array().unwrap().len(), 20);
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        request["run_id"] = json!("test-media-02");
        assert_eq!(
            runner.handle(&request, &mut last).unwrap()["code"],
            "rate_limited"
        );
        last.last_start = None;
        assert_eq!(
            runner.handle(&request, &mut last).unwrap()["type"],
            "plugin_started"
        );
        request["type"] = json!("plugin_cancel");
        assert_eq!(
            runner.handle(&request, &mut last).unwrap()["code"],
            "cancelled"
        );
        assert!(runner.active.is_none());
        request["run_id"] = json!("test-media-01");
        request["type"] = json!("plugin_run");
        assert!(runner.handle(&request, &mut last).is_none());
    }
}
