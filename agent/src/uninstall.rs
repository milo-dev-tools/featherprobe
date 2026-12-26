//! A local opt-in and an authenticated panel may request removal of this
//! standard installation only. The unit runs the embedded, fixed helper and
//! must claim the job with the panel before stopping our systemd service.
use crate::Config;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const SERVICE: &str = "/system.slice/featherprobe-agent.service";
const UNIT: &str = "/etc/systemd/system/featherprobe-agent.service";
const CONFIG: &str = "/etc/featherprobe/agent.env";
const BIN: &str = "/usr/local/bin/featherprobe-agent";
const RUN: &str = "/usr/bin/systemd-run";
const SCRIPT: &str = include_str!("../../server/public/uninstall-agent.sh");
const LAUNCH_LIMIT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    job: &'a str,
    token: &'a str,
}

impl<'a> Request<'a> {
    fn parse(bytes: &'a [u8]) -> Option<Self> {
        if bytes.len() > 512 {
            return None;
        }
        // Deserialize the original frame to reject duplicate keys too.
        let req: Self = serde_json::from_slice(bytes).ok()?;
        let hex = |b: u8| b.is_ascii_digit() || matches!(b, b'a'..=b'f');
        let uuid = req.job.len() == 36
            && req.job.bytes().enumerate().all(|(n, b)| match n {
                8 | 13 | 18 | 23 => b == b'-',
                14 => b == b'4',
                19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
                _ => hex(b),
            });
        (req.kind == "agent_uninstall"
            && uuid
            && req.token.len() == 64
            && req.token.bytes().all(hex))
        .then_some(req)
    }
}

// Arguments passed to systemd are derived from the local configuration,
// never from an address, unit path or command in a received message.
fn panel(server: &str, id: &str) -> Option<String> {
    let key = id.strip_prefix("srv_")?;
    if key.is_empty()
        || key.len() > 32
        || !key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return None;
    }
    let host = server
        .strip_prefix("https://")
        .or_else(|| server.strip_prefix("wss://"))?;
    let host = host.strip_suffix('/').unwrap_or(host);
    let name = match host.split_once(':') {
        Some((name, port))
            if port.len() <= 5
                && port.bytes().all(|b| b.is_ascii_digit())
                && port.parse::<u16>().ok()? > 0 =>
        {
            name
        }
        Some(_) => return None,
        None => host,
    };
    if name.len() > 253
        || !name.split('.').all(|s| {
            !s.is_empty()
                && s.len() <= 63
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
    {
        return None;
    }
    Some(format!("https://{host}"))
}

fn service_cgroup(text: &str) -> bool {
    text.lines().any(|line| {
        let mut fields = line.splitn(3, ':');
        fields.next();
        matches!(fields.next(), Some("" | "name=systemd")) && fields.next() == Some(SERVICE)
    })
}

fn root_dir(name: &str) -> bool {
    fs::symlink_metadata(name).is_ok_and(|m| m.is_dir() && m.uid() == 0 && m.mode() & 0o022 == 0)
}

fn standard_file(name: &str) -> Option<fs::Metadata> {
    let m = fs::symlink_metadata(name).ok()?;
    (m.is_file() && m.uid() == 0 && m.nlink() == 1 && m.mode() & 0o6022 == 0).then_some(m)
}

fn has_line(text: &str, key: &str, expected: &str) -> bool {
    let mut entries = text.lines().filter_map(|line| line.strip_prefix(key));
    entries.next() == Some(expected) && entries.next().is_none()
}

fn configured(text: &str, cfg: &Config) -> bool {
    has_line(text, "FEATHERPROBE_ALLOW_UNINSTALL=", "1")
        && has_line(text, "FEATHERPROBE_ID=", &cfg.id)
        && has_line(text, "FEATHERPROBE_SERVER=", &cfg.server)
        && has_line(text, "FEATHERPROBE_TOKEN=", &cfg.token)
}

pub(super) fn authorized(cfg: &Config) -> Option<String> {
    if crate::setting(&["ALLOW_UNINSTALL"]).as_deref() != Some("1")
        || unsafe { libc::geteuid() } != 0
    {
        return None;
    }
    let origin = panel(&cfg.server, &cfg.id)?;
    if !service_cgroup(&fs::read_to_string("/proc/self/cgroup").ok()?)
        || ![
            "/",
            "/run",
            "/usr",
            "/usr/local",
            "/usr/local/bin",
            "/etc",
            "/etc/featherprobe",
            "/etc/systemd",
            "/etc/systemd/system",
        ]
        .iter()
        .all(|p| root_dir(p))
        || ![
            RUN,
            "/usr/bin/systemctl",
            "/usr/bin/curl",
            "/usr/bin/flock",
            "/bin/bash",
        ]
        .iter()
        .all(|p| {
            fs::metadata(p).is_ok_and(|m| m.is_file() && m.uid() == 0 && m.mode() & 0o122 == 0o100)
        })
    {
        return None;
    }
    let exe = fs::metadata("/proc/self/exe").ok()?;
    let bin = standard_file(BIN)?;
    let env = standard_file(CONFIG)?;
    if (exe.dev(), exe.ino()) != (bin.dev(), bin.ino())
        || env.mode() & 0o777 != 0o600
        || env.len() > 16384
        || standard_file(UNIT)?.len() > 16384
    {
        return None;
    }
    let unit = fs::read_to_string(UNIT).ok()?;
    (has_line(&unit, "ExecStart=", BIN)
        && (has_line(&unit, "User=", "root") || has_line(&unit, "User=", "0"))
        && has_line(&unit, "EnvironmentFile=", CONFIG)
        && configured(&fs::read_to_string(CONFIG).ok()?, cfg))
    .then_some(origin)
}

// The callback token exists only in memory. The detached service opens a
// private FIFO before it can read the token. Unlink the script and FIFO as
// soon as both ends are open, including on startup errors and timeouts.
struct Stage(PathBuf);
impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("cleanup.token"));
        let _ = fs::remove_file(self.0.join("cleanup"));
        let _ = fs::remove_dir(&self.0);
    }
}

impl Stage {
    fn create(base: &Path, job: &str, body: &str) -> io::Result<Self> {
        let path = base.join(format!("featherprobe-uninstall-{job}"));
        fs::DirBuilder::new().mode(0o700).create(&path)?;
        let stage = Self(path);
        let fifo = CString::new(stage.0.join("cleanup.token").as_os_str().as_encoded_bytes())?;
        if unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(stage.0.join("cleanup"))?;
        // fd 8 stays open through any later redirection of stdin.
        file.write_all(b"set +x\nexec 8< \"$0.token\" || exit 1\nexec 0<&8 || exit 1\n")?;
        file.write_all(body.as_bytes())?;
        Ok(stage)
    }

    fn send(self, mut cmd: Command, token: &str, timeout: Duration) -> io::Result<File> {
        let deadline = Instant::now() + timeout;
        let mut child = cmd
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        // systemd-run returns when the independent unit has been started.
        // A stalled system bus must not block the Agent indefinitely.
        loop {
            match child.try_wait()? {
                Some(status) if status.success() => break,
                Some(_) => return Err(io::ErrorKind::Other.into()),
                None if Instant::now() >= deadline => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(io::ErrorKind::TimedOut.into());
                }
                None => std::thread::sleep(Duration::from_millis(20)),
            }
        }
        let path = self.0.join("cleanup.token");
        let mut pipe = loop {
            match OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW)
                .open(&path)
            {
                Ok(fd) => break fd,
                Err(e) if e.raw_os_error() == Some(libc::ENXIO) && Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                Err(e) => return Err(e),
            }
        };
        drop(self);
        writeln!(pipe, "{token}")?;
        Ok(pipe)
    }
}

fn launch(req: &Request<'_>, origin: &str, id: &str) -> io::Result<File> {
    let stage = Stage::create(Path::new("/run"), req.job, SCRIPT)?;
    let mut cmd = Command::new(RUN);
    cmd.args([
        "--quiet",
        "--collect",
        "--no-ask-password",
        "--property=RuntimeMaxSec=90s",
        "--property=TimeoutStopSec=5s",
        "--property=UMask=0077",
    ])
    .arg(format!("--unit=featherprobe-uninstall-{}.service", req.job))
    .arg("/bin/bash")
    .arg(stage.0.join("cleanup"))
    .args(["remote", origin, id, req.job]);
    stage.send(cmd, req.token, LAUNCH_LIMIT)
}

#[derive(Default)]
pub(super) struct Guard {
    // Survive WebSocket reconnects without holding a plugin or terminal open.
    accepted: VecDeque<String>,
    pending: Option<(File, Instant)>,
}

impl Guard {
    pub(super) fn busy(&mut self) -> bool {
        if let Some((writer, started)) = &self.pending {
            let mut p = crate::terminal::interest(writer.as_raw_fd(), 0);
            // POLLERR on the writing end means the helper has exited. Also
            // bound the lock past the unit's runtime and stop time limits.
            if started.elapsed() < Duration::from_secs(100)
                && (unsafe { libc::poll(&mut p, 1, 0) } < 0 || p.revents & libc::POLLERR == 0)
            {
                return true;
            }
            self.pending = None;
        }
        false
    }

    pub(super) fn handle(
        &mut self,
        frame: &[u8],
        cfg: &Config,
        occupied: bool,
        advertised: bool,
    ) -> Option<Value> {
        let req = Request::parse(frame)?;
        let reason = if !advertised {
            "unauthorized"
        } else if self.busy() || occupied || self.accepted.iter().any(|job| job == req.job) {
            "busy"
        } else if let Some(origin) = authorized(cfg) {
            match launch(&req, &origin, &cfg.id) {
                Ok(pipe) => {
                    if self.accepted.len() == 32 {
                        self.accepted.pop_front();
                    }
                    self.accepted.push_back(req.job.into());
                    self.pending = Some((pipe, Instant::now()));
                    "ok"
                }
                Err(_) => "launch_failed",
            }
        } else {
            "unauthorized"
        };
        let status = if reason == "ok" { "accepted" } else { "failed" };
        Some(json!({"type":"agent_uninstall_ack","job":req.job,"status":status,"reason":reason}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::FileTypeExt;

    const JOB: &str = "aabbccdd-1234-4abc-bd9f-112233445566";
    fn frame() -> String {
        json!({"type":"agent_uninstall","job":JOB,"token":"8".repeat(64)}).to_string()
    }
    fn config() -> Config {
        Config {
            server: "https://node.example".into(),
            id: "srv_test".into(),
            token: "fp_fixture".into(),
            interval: 2,
            ws_ping_secs: 20,
            dead_after_secs: 60,
        }
    }

    #[test]
    fn request_is_strict_and_cannot_specify_shell_arguments() {
        let message = frame();
        assert!(Request::parse(message.as_bytes()).is_some());
        for invalid in [
            message.replace("aabbccdd", "AABBCCDD"),
            message.replace("-4abc-", "-1abc-"),
            message.replace("-bd9f-", "-7d9f-"),
            message.replace("agent_uninstall", "other"),
            message.replace(&"8".repeat(64), &"0".repeat(63)),
            message.replace(&"8".repeat(64), &"g".repeat(64)),
            message.replacen('{', r#"{"token":"0","#, 1),
            message.replacen('{', r#"{"command":"ignored","#, 1),
            message.replacen('{', r#"{"url":"https://other.example","#, 1),
            message.replacen('{', r#"{"id":"srv_other","#, 1),
            format!("{message}{}", " ".repeat(513)),
        ] {
            assert!(Request::parse(invalid.as_bytes()).is_none());
        }
    }

    #[test]
    fn policy_requires_exact_local_identity() {
        let cfg = config();
        let valid = "FEATHERPROBE_ALLOW_UNINSTALL=1\nFEATHERPROBE_ID=srv_test\nFEATHERPROBE_SERVER=https://node.example\nFEATHERPROBE_TOKEN=fp_fixture\n";
        assert!(configured(valid, &cfg));
        assert!(!configured(
            &valid.replace("UNINSTALL=1", "UNINSTALL=0"),
            &cfg
        ));
        assert!(!configured(&valid.replace("srv_test", "srv_changed"), &cfg));
        assert!(!configured(
            &valid.replace("node.example", "other.example"),
            &cfg
        ));
        assert!(!configured(&valid.replace("fp_fixture", "fp_new"), &cfg));
        assert!(!configured(
            &format!("{valid}FEATHERPROBE_ALLOW_UNINSTALL=1"),
            &cfg
        ));
        assert!(service_cgroup(&format!("0::{SERVICE}\n")));
        assert!(service_cgroup(&format!("1:name=systemd:{SERVICE}\n")));
        assert!(!service_cgroup(&format!("0::{SERVICE}/other\n")));
        assert!(!service_cgroup(&format!("0:memory:{SERVICE}\n")));
        assert_eq!(
            panel("wss://node.example:443/", &cfg.id).unwrap(),
            "https://node.example:443"
        );
        assert!(panel(&cfg.server, "srv_bad$").is_none());
        assert!(panel(&cfg.server, &format!("srv_{}", "a".repeat(33))).is_none());
        for invalid in [
            "ws://node.example",
            "http://node.example",
            "https://node.example/a",
            "https://user@node.example",
            "https://node.example?x",
            "https://node.example:0",
            "https://n.%a",
            "wss://n:123456",
            "https://-n",
            "https://n..x",
        ] {
            assert_eq!(panel(invalid, &cfg.id), None);
        }
    }

    #[test]
    fn denied_ack_never_contains_ticket_and_replayed_jobs_are_not_launched() {
        let mut removal = Guard::default();
        let cfg = config();
        let msg = frame();
        assert_eq!(
            removal.handle(msg.as_bytes(), &cfg, false, false).unwrap(),
            json!({"type":"agent_uninstall_ack","job":JOB,"status":"failed","reason":"unauthorized"})
        );
        assert_eq!(
            removal.handle(msg.as_bytes(), &cfg, true, true).unwrap()["reason"],
            "busy"
        );
        removal.accepted.push_back(JOB.into());
        assert_eq!(
            removal.handle(msg.as_bytes(), &cfg, false, true).unwrap()["reason"],
            "busy"
        );
        assert!(!removal.busy());
    }

    #[test]
    fn plugin_launch_and_management_are_blocked_while_removal_is_pending() {
        let mut runner = crate::plugins::Runner::new("https://unused.example");
        let mut guard = crate::plugins::Guard::default();
        guard.uninstalling = true;
        let run = json!({"type":"plugin_run","run_id":JOB,"plugin":"featherprobe-media","protocol_version":1});
        let manage = json!({"type":"plugin_manage","request_id":JOB,"action":"disable","plugin":"featherprobe-media","version":"0.1.0","protocol_version":1});
        for request in [run, manage] {
            let reply = runner
                .handle_wire(request.to_string().as_bytes(), &mut guard)
                .unwrap();
            assert_eq!(reply["code"], "busy");
            assert!(!runner.busy());
        }
    }

    #[test]
    fn failure_or_launcher_timeout_leaves_no_staging_files() {
        let dir = std::env::temp_dir();
        let id = format!("test-failure-{}", std::process::id());
        for action in ["exit 1", "exit 0", "while true; do :; done"] {
            let stage = Stage::create(&dir, &id, "exit 1").unwrap();
            let path = stage.0.clone();
            assert!(Stage::create(&dir, &id, "exit 1").is_err());
            let mut launch = Command::new("/bin/sh");
            launch.args(["-c", action]);
            assert!(stage
                .send(launch, &"0".repeat(64), Duration::from_millis(80))
                .is_err());
            assert!(!path.exists());
        }
    }

    #[test]
    fn private_fifo_handoff_and_helper_exit_release_guard() {
        let id = format!("test-handoff-{}", std::process::id());
        let body = r#"IFS= read -r secret || exit 1
            [ "${#secret}" = 64 ] || exit 2
            IFS= read -r done
        "#;
        let stage = Stage::create(&std::env::temp_dir(), &id, body).unwrap();
        let path = stage.0.clone();
        let file = path.join("cleanup");
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o700);
        assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o600);
        assert!(fs::metadata(path.join("cleanup.token"))
            .unwrap()
            .file_type()
            .is_fifo());
        let mut launcher = Command::new("/bin/sh");
        launcher.args(["-c", r#"/bin/sh "$1" &"#, "stub"]).arg(file);
        let writer = stage.send(launcher, &"1".repeat(64), LAUNCH_LIMIT).unwrap();
        let mut removal = Guard {
            pending: Some((writer, Instant::now())),
            ..Default::default()
        };
        assert!(!path.exists());
        assert!(removal.busy());
        removal
            .pending
            .as_mut()
            .unwrap()
            .0
            .write_all(b"done\n")
            .unwrap();
        for _ in 0..100 {
            if !removal.busy() {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("helper did not release its FIFO");
    }
}
