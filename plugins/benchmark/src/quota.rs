//! Read only this process's visible CPU limits. Never put group names,
//! paths, or error text in the shared report.
use std::fs::OpenOptions;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Component, Path};

fn read(path: &Path, limit: u64) -> Option<String> {
    let mut text = String::new();
    let size = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?
        .take(limit + 1)
        .read_to_string(&mut text)
        .ok()?;
    (size as u64 <= limit).then_some(text)
}

#[cfg(target_os = "linux")]
pub(super) fn visible_percent() -> Option<f64> {
    let groups = read(Path::new("/proc/self/cgroup"), 16384)?;
    find_limit(Path::new("/sys/fs/cgroup"), &groups)
}

fn find_limit(root: &Path, groups: &str) -> Option<f64> {
    // A hybrid hierarchy may have both records. The explicit v1 CPU
    // controller takes precedence over a unified record in that case.
    let mut unified = None;
    for line in groups.lines() {
        let (id, rest) = line.split_once(':')?;
        let (controllers, group) = rest.split_once(':')?;
        if controllers.split(',').any(|c| c == "cpu") {
            return ["cpu", "cpu,cpuacct", "cpuacct,cpu"]
                .iter()
                .find_map(|name| hierarchy(&root.join(name), group, false));
        }
        if id == "0" && controllers.is_empty() {
            unified = Some(group);
        }
    }
    hierarchy(root, unified?, true)
}

fn hierarchy(root: &Path, group: &str, unified: bool) -> Option<f64> {
    let relative = Path::new(group.strip_prefix('/')?);
    if relative
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
        || relative.components().count() > 32
    {
        return None;
    }
    let mut cap = None::<f64>;
    for ancestor in relative.ancestors() {
        let dir = root.join(ancestor);
        let pair = if unified {
            // The actual v2 root often has no cpu.max. A namespaced root can.
            read(&dir.join("cpu.max"), 128)
        } else {
            read(&dir.join("cpu.cfs_quota_us"), 64)
                .and_then(|q| Some(format!("{q} {}", read(&dir.join("cpu.cfs_period_us"), 64)?)))
        };
        let Some(text) = pair else { continue };
        let mut fields = text.split_ascii_whitespace();
        let quota = fields.next()?;
        if quota == "max" || quota == "-1" {
            continue;
        }
        let quota = quota.parse::<u64>().ok()?;
        let period = fields.next()?.parse::<u64>().ok()?;
        if quota == 0 || period == 0 || fields.next().is_some() {
            return None;
        }
        let pct = 100.0 * quota as f64 / period as f64;
        cap = Some(cap.unwrap_or(pct).min(pct));
    }
    cap.map(|p| (p * 100.0).round() / 100.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn read_only_visible_cpu_limits() {
        let root = std::env::temp_dir().join(format!("benchmark-groups-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        fs::create_dir_all(root.join("slice/service")).unwrap();
        let group = "0::/slice/service";
        assert_eq!(find_limit(&root, group), None);
        fs::write(root.join("slice/service/cpu.max"), "max 100000\n").unwrap();
        fs::write(root.join("slice/cpu.max"), "20000 100000\n").unwrap();
        assert_eq!(find_limit(&root, group), Some(20.0));
        fs::write(root.join("slice/service/cpu.max"), "12500 100000\n").unwrap();
        assert_eq!(find_limit(&root, group), Some(12.5));
        fs::write(root.join("slice/service/cpu.max"), "20000 0").unwrap();
        assert_eq!(find_limit(&root, group), None);
        assert_eq!(find_limit(&root, "0::/slice/../slice"), None);
        assert_eq!(find_limit(&root, "0:://slice"), None);

        let cpu = root.join("cpu,cpuacct/service");
        fs::create_dir_all(&cpu).unwrap();
        fs::write(cpu.join("cpu.cfs_quota_us"), "30000\n").unwrap();
        fs::write(cpu.join("cpu.cfs_period_us"), "100000\n").unwrap();
        let both = "0::/slice\n8:cpu,cpuacct:/service";
        assert_eq!(find_limit(&root, both), Some(30.0));
        fs::write(cpu.join("cpu.cfs_quota_us"), "-1").unwrap();
        assert_eq!(find_limit(&root, both), None);
        fs::remove_dir_all(root).unwrap();
    }
}
