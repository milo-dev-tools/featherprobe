//! Optional SSH helper. This asset belongs to a specific Agent release, not a
//! plugin descriptor. Its fixed name and digest are also the durable record of
//! store ownership. Never write or unlink the administrator's manual binary.
use super::{
    generic, plugin_dir, transfer_pinned, unlink_checked, Asset, GitHubRelease, InstallError,
    Result, Temp, ARCH, DENIED, FAILED, INVALID,
};
use crate::plugins::ssh_summary;
use serde_json::Value;
use std::ffi::CStr;
use std::fs::File;
use std::os::unix::fs::MetadataExt;
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::{Duration, Instant};

pub(in crate::plugins) const NAME: &CStr = c".featherprobe-ssh-summary-v1";
const RELEASE: GitHubRelease = GitHubRelease {
    id: "featherprobe-agent",
    tag: "0.14.0",
};

pub(in crate::plugins) fn pin() -> Result<(u64, &'static str)> {
    match ARCH {
        "aarch64" => Ok((
            337328,
            "9e247569a5f190f3cf742dc0f141ddcf7847dd1ce4564bb0fa9710f81c79a3ae",
        )),
        "x86_64" => Ok((
            377960,
            "a556632fc0a1d481bc8bbf80654322f3a2bf71b630148ff92bb98c413c831351",
        )),
        _ => Err("unsupported_arch"),
    }
}

fn stage(mut temp: Temp) -> Result<Temp> {
    let (bytes, digest) = pin()?;
    // Exact digest pinned in the Agent, not a signature supplied by a caller.
    #[cfg(test)]
    if std::env::var_os("FP_OFFLINE_SSH_STORE").is_some() {
        transfer_pinned(
            &mut temp,
            bytes,
            digest,
            File::open("/payload").map_err(|_| FAILED)?,
        )
        .map_err(InstallError::code)?;
        return Ok(temp);
    }
    let mut response = RELEASE
        .fetch(Asset::SshCollector, 40)
        .map_err(InstallError::code)?;
    transfer_pinned(&mut temp, bytes, digest, response.body_mut().as_reader())
        .map_err(InstallError::code)?;
    Ok(temp)
}

// The worker can only stage bytes. Losing the socket drops the receiver, so a
// late download can never publish a file or change the live permissions.
enum Operation {
    Install {
        rx: Receiver<Result<Temp>>,
        package: Value,
    },
    Remove(File),
}

pub(in crate::plugins) struct Change {
    pub(in crate::plugins) id: String,
    op: Operation,
    deadline: Instant,
}

impl Change {
    pub(in crate::plugins) fn start(id: &str, msg: &Value, install: bool) -> Result<Self> {
        let dir = plugin_dir()?;
        let op = if install {
            generic::verify_installed(&dir, msg)?;
            let temp = Temp::new(&dir, id, "ssh")?;
            let (tx, rx) = mpsc::sync_channel(1);
            std::thread::Builder::new()
                .name("ssh-install".into())
                .spawn(move || {
                    let _ = tx.send(stage(temp));
                })
                .map_err(|_| FAILED)?;
            Operation::Install {
                rx,
                package: msg.clone(),
            }
        } else {
            Operation::Remove(ssh_summary::verified(&dir, NAME, pin()?.1)?)
        };
        Ok(Self {
            id: id.into(),
            op,
            deadline: Instant::now() + Duration::from_secs(45),
        })
    }

    pub(in crate::plugins) fn poll(&self) -> Option<Result<&'static str>> {
        if Instant::now() >= self.deadline {
            return Some(Err("timeout"));
        }
        match &self.op {
            Operation::Remove(expected) => Some(remove(expected).map(|_| ssh_summary::REMOVE)),
            Operation::Install { rx, package } => match rx.try_recv() {
                Err(TryRecvError::Empty) => None,
                Err(TryRecvError::Disconnected) => Some(Err(FAILED)),
                Ok(result) => Some(
                    result.and_then(|temp| commit(temp, package).map(|_| ssh_summary::INSTALL)),
                ),
            },
        }
    }
}

fn commit(mut temp: Temp, package: &Value) -> Result<()> {
    let dir = plugin_dir()?;
    let here = dir.metadata().map_err(|_| DENIED)?;
    let original = temp.dir.metadata().map_err(|_| DENIED)?;
    if (here.dev(), here.ino()) != (original.dev(), original.ino()) {
        return Err(DENIED);
    }
    // The package may have changed while the file was being downloaded.
    generic::verify_installed(&dir, package)?;
    let (bytes, digest) = pin()?;
    if temp.file.metadata().map_err(|_| DENIED)?.len() != bytes {
        return Err(INVALID);
    }
    // Re-open the staged file for a second digest check just before publication.
    let mut check = super::protected_file(&dir, &temp.name)?;
    if crate::plugins::file_hash(&mut check)? != digest {
        return Err(INVALID);
    }
    temp.publish(NAME, 0o755, false)?;
    dir.sync_all().map_err(|_| FAILED)
}

fn remove(expected: &File) -> Result<()> {
    let dir = plugin_dir()?;
    ssh_summary::verified(&dir, NAME, pin()?.1)?;
    unlink_checked(&dir, NAME, expected)?;
    dir.sync_all().map_err(|_| FAILED)
}

#[test]
fn fixed_helper_release() {
    let base =
        "https://github.com/milo-dev-tools/featherprobe/releases/download/featherprobe-agent-v0.14.0";
    assert_eq!(
        RELEASE.url(Asset::SshCollector),
        format!("{base}/featherprobe-ssh-summary-{ARCH}")
    );
    let (bytes, digest) = pin().unwrap();
    assert!((1..=super::MAX_BYTES).contains(&bytes));
    super::hex::<32>(digest).unwrap();
}
