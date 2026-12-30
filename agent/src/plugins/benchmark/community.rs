//! A community download needs a fresh confirmation but no interval between jobs.
//! Keep consumed run IDs (as digests) across Agent restarts for the grant lifetime.
use super::{mkdir, private_dir, File, Result, GRANT_LIFETIME, SCRATCH};
use ring::digest::{digest, SHA256};
use std::ffi::{CStr, CString};
use std::os::unix::io::AsRawFd;
use std::time::Duration;

const ROOT: &CStr = c"featherprobe-regionspeed-community";
const MAX_MARKERS: usize = 64;

fn marker(id: &str) -> CString {
    let name: String = digest(&SHA256, id.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    CString::new(name).expect("hex digest")
}

// Only the root-owned, locked directory is enumerated. Never evict a live grant
// to make space, or follow/remove an unrecognized entry.
fn prune(dir: &File) -> Result<()> {
    let entries = std::fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd()))
        .map_err(|_| SCRATCH)?
        .take(MAX_MARKERS + 1)
        .collect::<std::io::Result<Vec<_>>>()
        .map_err(|_| SCRATCH)?;
    if entries.len() > MAX_MARKERS {
        return Err(SCRATCH);
    }
    let mut live = 0;
    for entry in entries {
        let name = entry.file_name().into_string().map_err(|_| SCRATCH)?;
        if name.len() != 64 || !name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(SCRATCH);
        }
        let name = CString::new(name).map_err(|_| SCRATCH)?;
        let child = private_dir(dir, &name)?;
        let created = child
            .metadata()
            .and_then(|m| m.modified())
            .map_err(|_| SCRATCH)?;
        if created.elapsed().unwrap_or_default() < Duration::from_secs(GRANT_LIFETIME) {
            live += 1;
        } else if unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), libc::AT_REMOVEDIR) } != 0
        {
            return Err(SCRATCH);
        }
    }
    if live >= MAX_MARKERS {
        return Err("rate_limited");
    }
    Ok(())
}

pub(super) fn claim(runtime: &File, id: &str) -> Result<File> {
    mkdir(runtime, ROOT)?;
    let lock = private_dir(runtime, ROOT)?;
    prune(&lock)?;
    if !mkdir(&lock, &marker(id))? {
        return Err("rate_limited");
    }
    Ok(lock)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::{benchmark::prepare, regionspeed};
    use serde_json::{json, Value};
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::path::Path;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    #[ignore = "requires root and a fresh /run in a disposable Linux VM"]
    fn community_replay_guard_in_offline_vm() {
        assert_eq!(
            std::env::var("FEATHERPROBE_OFFLINE_TEST").as_deref(),
            Ok("community")
        );
        let root = Path::new("/run").join(ROOT.to_str().unwrap());
        let regular = Path::new("/run/featherprobe-regionspeed");
        assert!(!root.exists() && !regular.exists());
        let request = |n: usize, target: &str| {
            json!({
                "plugin":regionspeed::ID, "version":regionspeed::POOL_VERSION,
                "run_id":format!("ab335da9-fce1-41de-8721-{n:012x}"),
                "params":{"targets":[target],"direction":"download","ip":"auto","network_mib":10},
                "benchmark":{"confirmed":true,"cpu_threads":1,"temporary_bytes":0,"network_bytes":10 << 20,
                    "expires_at":SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()+GRANT_LIFETIME}
            })
        };
        let launch = |v: &Value| prepare(v, &v["params"]);
        let first = request(0, "community_hk");
        let mut invalid = first.clone();
        invalid["benchmark"]["confirmed"] = json!(false);
        assert_eq!(launch(&invalid).err(), Some("confirmation_required"));
        assert!(!root.exists());
        let running = launch(&first).unwrap();
        assert!(
            running.community_lock.is_some() && running.allow_network && running.file.is_none()
        );
        assert_eq!(launch(&request(1, "community_uk")).err(), Some("busy"));
        drop(running);
        // Reopen /run from scratch. A restart cannot reuse the previous grant.
        assert_eq!(launch(&first).err(), Some("rate_limited"));
        assert!(!regular.exists());
        drop(launch(&request(1000, "tokyo")).unwrap());
        assert_eq!(launch(&request(1001, "tokyo")).err(), Some("rate_limited"));
        let normal_mtime = regular.metadata().unwrap().modified().unwrap();
        for n in 1..MAX_MARKERS {
            drop(launch(&request(n, "community_uk")).unwrap());
        }
        assert_eq!(
            regular.metadata().unwrap().modified().unwrap(),
            normal_mtime
        );
        let next = request(MAX_MARKERS, "community_hk");
        assert_eq!(launch(&next).err(), Some("rate_limited"));
        assert_eq!(fs::read_dir(&root).unwrap().count(), MAX_MARKERS);
        let expired = root.join(marker(first["run_id"].as_str().unwrap()).to_str().unwrap());
        File::open(&expired)
            .unwrap()
            .set_modified(UNIX_EPOCH)
            .unwrap();
        drop(launch(&next).unwrap());
        assert!(!expired.exists());
        assert_eq!(fs::read_dir(&root).unwrap().count(), MAX_MARKERS);
        assert_eq!(
            launch(&request(1, "community_uk")).err(),
            Some("rate_limited")
        );
        let trap = root.join(marker(next["run_id"].as_str().unwrap()).to_str().unwrap());
        fs::remove_dir(&trap).unwrap();
        symlink(regular, &trap).unwrap();
        assert_eq!(
            launch(&request(999, "community_uk")).err(),
            Some("policy_denied")
        );
        assert!(trap.is_symlink() && regular.is_dir());
    }
}
