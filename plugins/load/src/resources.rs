//! Host-wide readings visible to the plugin. Missing kernel interfaces and
//! counter resets are distinct from a measured zero.
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::time::Instant;

#[derive(Clone, Copy, Default)]
pub struct Stats {
    pub cores: Option<f64>,
    pub load1: Option<f64>,
    pub load5: Option<f64>,
    pub load15: Option<f64>,
    pub cpu_busy: Option<f64>,
    pub iowait: Option<f64>,
    pub steal: Option<f64>,
    pub mem_total_mib: Option<f64>,
    pub mem_available_mib: Option<f64>,
    pub swap_total_mib: Option<f64>,
    pub swap_free_mib: Option<f64>,
    pub read_mib_s: Option<f64>,
    pub write_mib_s: Option<f64>,
    pub swap_in_mib_s: Option<f64>,
    pub swap_out_mib_s: Option<f64>,
    pub cpu_psi: Option<f64>,
    pub io_psi: Option<f64>,
    pub mem_psi: Option<f64>,
    pub running: Option<f64>,
    pub blocked: Option<f64>,
}

type Disks = BTreeMap<OsString, [u64; 2]>;

pub struct Snapshot {
    gauges: Stats,
    cpu: Option<[u64; 8]>,
    swap: [Option<u64>; 2],
    swap_at: Instant,
    disks: Option<Disks>,
    disks_at: Instant,
}

fn read(path: impl AsRef<Path>) -> Option<String> {
    const LIMIT: u64 = 512 * 1024;
    let mut text = String::new();
    File::open(path)
        .ok()?
        .take(LIMIT + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() <= LIMIT as usize).then_some(text)
}

fn counter(text: &str, key: &str) -> Option<u64> {
    let line = text
        .lines()
        .find(|l| l.split_ascii_whitespace().next() == Some(key))?;
    line.split_ascii_whitespace().nth(1)?.parse().ok()
}

fn cpu_times(stat: &str) -> Option<[u64; 8]> {
    let mut fields = stat.lines().next()?.split_ascii_whitespace();
    if fields.next()? != "cpu" {
        return None;
    }
    // The later guest and guest_nice columns already count toward user/nice.
    let mut times = [0; 8];
    for t in &mut times {
        *t = fields.next()?.parse().ok()?;
    }
    Some(times)
}

fn cpu_pct(before: [u64; 8], after: [u64; 8]) -> Option<[f64; 3]> {
    let mut ticks = [0.; 8];
    for i in 0..8 {
        ticks[i] = after[i].checked_sub(before[i])? as f64;
    }
    let total = ticks.iter().sum::<f64>();
    let [user, nice, system, _, wait, irq, softirq, steal] = ticks;
    let busy = user + nice + system + irq + softirq;
    (total > 0.).then(|| [busy, wait, steal].map(|n| n * 100. / total))
}

fn psi(text: &str) -> Option<f64> {
    text.lines()
        .find(|l| l.starts_with("some "))?
        .split_ascii_whitespace()
        .find_map(|s| s.strip_prefix("avg10="))?
        .parse()
        .ok()
        .filter(|v| (0.0..=100.0).contains(v))
}

fn gauges(stat: &str, memory: &str, load: &str) -> Stats {
    let cores = stat
        .lines()
        .filter(|l| l.starts_with("cpu") && l.as_bytes().get(3).is_some_and(u8::is_ascii_digit))
        .count();
    let mib = |key| counter(memory, key).map(|kb| kb as f64 / 1024.);
    let average = |i| {
        load.split_ascii_whitespace()
            .nth(i)?
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite() && *n >= 0.)
    };
    Stats {
        cores: (cores > 0).then_some(cores as f64),
        running: counter(stat, "procs_running").map(|n| n as f64),
        blocked: counter(stat, "procs_blocked").map(|n| n as f64),
        mem_total_mib: mib("MemTotal:").filter(|v| *v > 0.),
        mem_available_mib: mib("MemAvailable:"),
        swap_total_mib: mib("SwapTotal:"),
        swap_free_mib: mib("SwapFree:"),
        load1: average(0),
        load5: average(1),
        load15: average(2),
        ..Stats::default()
    }
}

fn disk_sectors(stat: &str) -> Option<[u64; 2]> {
    let mut fields = stat.split_ascii_whitespace();
    // Fields 3 and 7 in /sys/block/<disk>/stat count 512-byte sectors.
    Some([fields.nth(2)?.parse().ok()?, fields.nth(3)?.parse().ok()?])
}

fn disks(root: &Path) -> Option<Disks> {
    // /sys/block contains whole devices only. Skip stacked devices (LVM,
    // RAID, etc.) with backing disks, plus RAM and file-backed loop devices.
    let mut out = Disks::new();
    for (index, item) in fs::read_dir(root).ok()?.enumerate() {
        if index >= 1024 {
            return None;
        }
        let item = item.ok()?;
        let name = item.file_name();
        if ["loop", "ram", "zram"]
            .iter()
            .any(|s| name.to_string_lossy().starts_with(s))
        {
            continue;
        }
        let path = item.path();
        if fs::read_dir(path.join("slaves"))
            .ok()?
            .next()
            .transpose()
            .ok()?
            .is_some()
        {
            continue;
        }
        out.insert(name, disk_sectors(&read(path.join("stat"))?)?);
    }
    (!out.is_empty()).then_some(out)
}

fn disk_rate(old: &Disks, new: &Disks, seconds: f64) -> Option<[f64; 2]> {
    if seconds <= 0. || old.len() != new.len() || old.is_empty() {
        return None;
    }
    let mut delta = [0.; 2];
    for (name, b) in new {
        let a = old.get(name)?;
        for i in 0..2 {
            delta[i] += b[i].checked_sub(a[i])? as f64;
        }
    }
    Some(delta.map(|n| n / 2048. / seconds))
}

pub fn sample() -> Snapshot {
    let stat = read("/proc/stat").unwrap_or_default();
    let swap_text = read("/proc/vmstat").unwrap_or_default();
    let swap_at = Instant::now();
    let disk_stats = disks(Path::new("/sys/block"));
    let disks_at = Instant::now();
    let mut gauges = gauges(
        &stat,
        &read("/proc/meminfo").unwrap_or_default(),
        &read("/proc/loadavg").unwrap_or_default(),
    );
    let pressure = |file| read(file).as_deref().and_then(psi);
    gauges.cpu_psi = pressure("/proc/pressure/cpu");
    gauges.io_psi = pressure("/proc/pressure/io");
    gauges.mem_psi = pressure("/proc/pressure/memory");
    Snapshot {
        gauges,
        cpu: cpu_times(&stat),
        swap: [
            counter(&swap_text, "pswpin"),
            counter(&swap_text, "pswpout"),
        ],
        swap_at,
        disks: disk_stats,
        disks_at,
    }
}

pub fn summarize(a: &Snapshot, b: &Snapshot) -> Stats {
    let mut stats = b.gauges;
    if let Some([busy, wait, steal]) = a.cpu.zip(b.cpu).and_then(|(x, y)| cpu_pct(x, y)) {
        stats.cpu_busy = Some(busy);
        stats.iowait = Some(wait);
        stats.steal = Some(steal);
    }
    let elapsed = b
        .disks_at
        .saturating_duration_since(a.disks_at)
        .as_secs_f64();
    if let Some([read, write]) = a
        .disks
        .as_ref()
        .zip(b.disks.as_ref())
        .and_then(|(x, y)| disk_rate(x, y, elapsed))
    {
        stats.read_mib_s = Some(read);
        stats.write_mib_s = Some(write);
    }
    let seconds = b.swap_at.saturating_duration_since(a.swap_at).as_secs_f64();
    // SAFETY: sysconf(_SC_PAGESIZE) takes no pointers or process state.
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if page > 0 && seconds > 0. {
        let rate = |i: usize| {
            Some(b.swap[i]?.checked_sub(a.swap[i]?)? as f64 * page as f64 / 1_048_576. / seconds)
        };
        stats.swap_in_mib_s = rate(0);
        stats.swap_out_mib_s = rate(1);
    }
    stats
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aggregate_excludes_idle_wait_steal_and_guest_from_busy() {
        let a = cpu_times("cpu  1 2 3 4 5 6 7 8 1 0").unwrap();
        let b = cpu_times("cpu  21 4 13 54 15 7 9 13 13 1").unwrap();
        assert_eq!(cpu_pct(a, b), Some([35., 10., 5.]));
        assert_eq!(cpu_pct(a, a), None);
        assert_eq!(cpu_pct(b, a), None);
        assert_eq!(cpu_times("cpu 1 2 3 4 5"), None);
    }

    #[test]
    fn missing_is_not_zero() {
        let s = gauges(
            "cpu 1 2\ncpu0 0\ncpu2 0\nprocs_running 3\nprocs_blocked 0",
            "MemTotal: 4096 kB\nMemFree: 1024 kB\nSwapTotal: 0 kB",
            "0.42 NaN 0.12 4/500 1",
        );
        assert_eq!((s.load1, s.load5, s.load15), (Some(0.42), None, Some(0.12)));
        assert_eq!(
            (s.running, s.blocked, s.cores),
            (Some(3.), Some(0.), Some(2.))
        );
        assert_eq!(s.mem_total_mib, Some(4.));
        assert_eq!(s.mem_available_mib, None);
        assert_eq!(s.swap_total_mib, Some(0.));
        assert_eq!(
            psi("full avg10=66\nsome avg60=3 avg10=7.2 total=11"),
            Some(7.2)
        );
        assert_eq!(psi("some avg10=110"), None);
        assert_eq!(psi("full avg10=0"), None);
    }

    #[test]
    fn swap_uses_elapsed_time_and_system_page_size() {
        let now = Instant::now();
        let fixture = |swap, swap_at| Snapshot {
            gauges: Stats::default(),
            cpu: None,
            swap,
            swap_at,
            disks: None,
            disks_at: now,
        };
        let first = fixture([Some(5), Some(3)], now);
        let last = fixture(
            [Some(261), Some(0)],
            now + std::time::Duration::from_secs(2),
        );
        let s = summarize(&first, &last);
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        assert_eq!(s.swap_in_mib_s, Some(page as f64 / 8192.));
        assert_eq!(s.swap_out_mib_s, None);
        assert_eq!(summarize(&first, &first).swap_in_mib_s, None);
        assert_eq!((s.cpu_busy, s.read_mib_s), (None, None));
    }

    #[test]
    fn per_device_delta_and_counter_resets() {
        let first = disk_sectors("10 11 4096 5 6 7 2048 9").unwrap();
        let a = Disks::from([("vda".into(), first), ("vdb".into(), [0, 0])]);
        let b = Disks::from([("vda".into(), [8192, 2048]), ("vdb".into(), [0, 8192])]);
        assert_eq!(disk_rate(&a, &b, 2.), Some([1., 2.]));
        assert_eq!(disk_rate(&a, &b, 0.), None);
        assert_eq!(disk_rate(&b, &a, 2.), None);
        assert_eq!(disk_rate(&a, &Disks::new(), 2.), None);
    }
}
