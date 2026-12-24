//! Only inspect this process's visible CPU hierarchy. Never disclose group
//! names, paths, or error text in the shared report.
use super::Quota;
use std::fs::OpenOptions;
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Component, Path};

fn read(path: &Path, limit: u64) -> io::Result<String> {
    let mut text = String::new();
    let size = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?
        .take(limit + 1)
        .read_to_string(&mut text)?;
    if size as u64 > limit {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(text)
}

#[cfg(target_os = "linux")]
pub(super) fn visible() -> Quota {
    match read(Path::new("/proc/self/cgroup"), 16384) {
        Ok(groups) => find_limit(Path::new("/sys/fs/cgroup"), &groups),
        Err(_) => Quota::Unknown,
    }
}

fn find_limit(root: &Path, groups: &str) -> Quota {
    // In a hybrid hierarchy the explicit v1 CPU controller takes precedence.
    let mut unified = None;
    for line in groups.lines() {
        let mut parts = line.splitn(3, ':');
        let (Some(id), Some(controllers), Some(group)) = (parts.next(), parts.next(), parts.next())
        else {
            return Quota::Unknown;
        };
        if controllers.split(',').any(|c| c == "cpu") {
            for name in ["cpu", "cpu,cpuacct", "cpuacct,cpu"] {
                let dir = root.join(name);
                match dir.try_exists() {
                    Ok(true) => return hierarchy(&dir, group, false).unwrap_or(Quota::Unknown),
                    Ok(false) => continue,
                    Err(_) => return Quota::Unknown,
                }
            }
            return Quota::Unknown;
        }
        if id == "0" && controllers.is_empty() {
            unified = Some(group);
        }
    }
    unified
        .and_then(|group| hierarchy(root, group, true))
        .unwrap_or(Quota::Unknown)
}

fn hierarchy(root: &Path, group: &str, unified: bool) -> Option<Quota> {
    let relative = Path::new(group.strip_prefix('/')?);
    if relative
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
        || relative.components().count() > 32
    {
        return None;
    }
    let mut result = Quota::Unknown;
    for ancestor in relative.ancestors() {
        let dir = root.join(ancestor);
        let pair = if unified {
            match read(&dir.join("cpu.max"), 128) {
                Ok(text) => text,
                // The global v2 root normally lacks cpu.max. In a namespace
                // the visible root may have a limit; don't silently skip it.
                Err(e)
                    if ancestor.as_os_str().is_empty() && e.kind() == io::ErrorKind::NotFound =>
                {
                    continue
                }
                Err(_) => return None,
            }
        } else {
            let quota = read(&dir.join("cpu.cfs_quota_us"), 64).ok()?;
            let period = read(&dir.join("cpu.cfs_period_us"), 64).ok()?;
            format!("{quota} {period}")
        };
        let mut fields = pair.split_ascii_whitespace();
        let quota = fields.next()?;
        let period = fields.next()?.parse::<u64>().ok()?;
        if period == 0 || fields.next().is_some() {
            return None;
        }
        if quota == (if unified { "max" } else { "-1" }) {
            if result == Quota::Unknown {
                result = Quota::NoLimit;
            }
            continue;
        }
        let quota = quota.parse::<u64>().ok()?;
        let pct = super::rounded(Some(100.0 * quota as f64 / period as f64))?;
        if pct == 0.0 {
            return None;
        }
        result = Quota::Limited(match result {
            Quota::Limited(current) => current.min(pct),
            _ => pct,
        });
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use Quota::*;

    #[test]
    fn read_only_visible_cpu_limits() {
        let root = std::env::temp_dir().join(format!(
            "benchmark-groups-{}-{:016x}",
            std::process::id(),
            crate::random_suffix()
        ));
        fs::create_dir(&root).unwrap();
        fs::create_dir_all(root.join("slice/service")).unwrap();
        let group = "0::/slice/service";
        assert_eq!(find_limit(&root, group), Unknown);
        assert_eq!(find_limit(&root, "0::/"), Unknown);
        fs::write(root.join("slice/service/cpu.max"), "max 100000\n").unwrap();
        assert_eq!(find_limit(&root, group), Unknown); // missing parent
        fs::write(root.join("slice/cpu.max"), "max 100000\n").unwrap();
        assert_eq!(find_limit(&root, group), NoLimit);
        fs::write(root.join("slice/cpu.max"), "20000 100000\n").unwrap();
        assert_eq!(find_limit(&root, group), Limited(20.0));
        fs::write(root.join("slice/service/cpu.max"), "12500 100000\n").unwrap();
        assert_eq!(find_limit(&root, group), Limited(12.5));
        fs::write(root.join("cpu.max"), "10000 100000").unwrap();
        assert_eq!(find_limit(&root, group), Limited(10.0));
        for invalid in [
            "20000 0",
            "max 0",
            "max",
            "-1 100000",
            "max 100000 extra",
            "",
        ] {
            fs::write(root.join("slice/service/cpu.max"), invalid).unwrap();
            assert_eq!(find_limit(&root, group), Unknown);
        }
        assert_eq!(find_limit(&root, "0::/slice/../slice"), Unknown);
        assert_eq!(find_limit(&root, "0:://slice"), Unknown);

        let cpu = root.join("cpu,cpuacct/service");
        fs::create_dir_all(&cpu).unwrap();
        let parent = cpu.parent().unwrap();
        fs::write(cpu.join("cpu.cfs_quota_us"), "30000\n").unwrap();
        fs::write(cpu.join("cpu.cfs_period_us"), "100000\n").unwrap();
        let both = "0::/slice\n8:cpu,cpuacct:/service";
        assert_eq!(find_limit(&root, both), Unknown);
        fs::write(parent.join("cpu.cfs_quota_us"), "-1").unwrap();
        fs::write(parent.join("cpu.cfs_period_us"), "100000\n").unwrap();
        assert_eq!(find_limit(&root, both), Limited(30.0));
        fs::write(cpu.join("cpu.cfs_quota_us"), "-1").unwrap();
        assert_eq!(find_limit(&root, both), NoLimit);
        fs::write(parent.join("cpu.cfs_quota_us"), "250000").unwrap();
        assert_eq!(find_limit(&root, both), Limited(250.0));
        fs::remove_dir_all(root).unwrap();
    }
}
