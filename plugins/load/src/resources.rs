//! Host-wide readings visible to the plugin. Missing kernel interfaces and
//! counter resets are distinct from a measured zero.
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Read};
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
    pub disk_sample_ms: u64,
    pub disk_state: DiskState,
    pub psi_state: PsiState,
}

// These discriminants are part of the report format. Never send raw errors,
// device names, paths, or inferred kernel configuration to the panel.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(u8)]
pub enum DiskState {
    Ready = 0,
    Missing = 1,
    Denied = 2,
    NoDevices = 3,
    Changed = 4,
    Reset = 5,
    #[default]
    Invalid = 6,
}

impl From<io::Error> for DiskState {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::NotFound => Self::Missing,
            io::ErrorKind::PermissionDenied => Self::Denied,
            _ => Self::Invalid,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(u8)]
pub enum PsiState {
    Ready = 0,
    Missing = 1,
    Denied = 2,
    Partial = 3,
    #[default]
    Invalid = 4,
}

type Disks = BTreeMap<OsString, [u64; 2]>;

pub struct Snapshot {
    gauges: Stats,
    cpu: Option<[u64; 8]>,
    swap: [Option<u64>; 2],
    swap_at: Instant,
    disks: Result<Disks, DiskState>,
    disks_at: Instant,
}

fn read(path: impl AsRef<Path>) -> io::Result<String> {
    const LIMIT: u64 = 512 * 1024;
    let mut text = String::new();
    File::open(path)?
        .take(LIMIT + 1)
        .read_to_string(&mut text)?;
    if text.len() > LIMIT as usize {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(text)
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

fn pressure(stats: &mut Stats, files: [io::Result<String>; 3]) {
    let mut missing = 0;
    let mut denied = 0;
    let values = files.map(|file| match file {
        Ok(text) => psi(&text),
        Err(e) => {
            match e.kind() {
                io::ErrorKind::NotFound => missing += 1,
                io::ErrorKind::PermissionDenied => denied += 1,
                _ => {}
            }
            None
        }
    });
    [stats.cpu_psi, stats.io_psi, stats.mem_psi] = values;
    stats.psi_state = match values.iter().flatten().count() {
        3 => PsiState::Ready,
        0 if missing == 3 => PsiState::Missing,
        0 if denied > 0 => PsiState::Denied,
        0 => PsiState::Invalid,
        _ => PsiState::Partial,
    };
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

fn disks(root: &Path) -> Result<Disks, DiskState> {
    // /sys/block contains whole devices only. Skip stacked devices (LVM,
    // RAID, etc.) with backing disks, plus RAM and file-backed loop devices.
    let mut out = Disks::new();
    for (index, item) in fs::read_dir(root)?.enumerate() {
        if index >= 1024 {
            return Err(DiskState::Invalid);
        }
        let item = item?;
        let name = item.file_name();
        if ["loop", "ram", "zram"]
            .iter()
            .any(|s| name.to_string_lossy().starts_with(s))
        {
            continue;
        }
        let path = item.path();
        if fs::read_dir(path.join("slaves"))?
            .next()
            .transpose()?
            .is_some()
        {
            continue;
        }
        let sectors = disk_sectors(&read(path.join("stat"))?).ok_or(DiskState::Invalid)?;
        out.insert(name, sectors);
    }
    Ok(out)
}

fn disk_rate(old: &Disks, new: &Disks, seconds: f64) -> Result<[f64; 2], DiskState> {
    if seconds <= 0. || !seconds.is_finite() {
        return Err(DiskState::Invalid);
    }
    if old.keys().ne(new.keys()) {
        return Err(DiskState::Changed);
    }
    if old.is_empty() {
        return Err(DiskState::NoDevices);
    }
    let mut delta = [0.; 2];
    for (a, b) in old.values().zip(new.values()) {
        for i in 0..2 {
            delta[i] += b[i].checked_sub(a[i]).ok_or(DiskState::Reset)? as f64;
        }
    }
    let rates = delta.map(|n| n / 2048. / seconds);
    if rates.iter().any(|rate| *rate > crate::MAX_VALUE) {
        return Err(DiskState::Invalid);
    }
    Ok(rates)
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
    pressure(
        &mut gauges,
        [
            "/proc/pressure/cpu",
            "/proc/pressure/io",
            "/proc/pressure/memory",
        ]
        .map(read),
    );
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
    let elapsed = b.disks_at.saturating_duration_since(a.disks_at);
    stats.disk_sample_ms = elapsed.as_millis() as u64;
    let rates = match (&a.disks, &b.disks) {
        (Ok(old), Ok(new)) => disk_rate(old, new, elapsed.as_secs_f64()),
        (Err(state), _) | (_, Err(state)) => Err(*state),
    };
    match rates {
        Ok([read, write]) => {
            stats.read_mib_s = Some(read);
            stats.write_mib_s = Some(write);
            stats.disk_state = DiskState::Ready;
        }
        Err(state) => stats.disk_state = state,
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
            disks: Err(DiskState::Missing),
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
        assert_eq!(disk_rate(&a, &b, 2.), Ok([1., 2.]));
        assert_eq!(disk_rate(&a, &a, 2.), Ok([0., 0.]));
        assert_eq!(disk_rate(&a, &b, 0.), Err(DiskState::Invalid));
        assert_eq!(disk_rate(&b, &a, 2.), Err(DiskState::Reset));
        assert_eq!(disk_rate(&a, &Disks::new(), 2.), Err(DiskState::Changed));
        let replaced = Disks::from([("vda".into(), first), ("vdc".into(), [0, 0])]);
        assert_eq!(disk_rate(&a, &replaced, 2.), Err(DiskState::Changed));
    }

    #[test]
    fn disk_directory_excludes_stacked_devices_and_rejects_partial_reads() {
        let root =
            std::env::temp_dir().join(format!("featherprobe-load-block-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        assert_eq!(disks(&root.join("missing")), Err(DiskState::Missing));
        fs::create_dir(root.join("loop0")).unwrap();
        fs::create_dir_all(root.join("dm-0/slaves/vda")).unwrap();
        assert_eq!(disks(&root), Ok(Disks::new()));

        fs::create_dir_all(root.join("vda/slaves")).unwrap();
        fs::write(root.join("vda/stat"), "1 2 3 4 5 6 7 8\n").unwrap();
        assert_eq!(disks(&root), Ok(Disks::from([("vda".into(), [3, 7])])));
        fs::create_dir_all(root.join("vdb/slaves")).unwrap();
        fs::write(root.join("vdb/stat"), "1 2 3").unwrap();
        assert_eq!(disks(&root), Err(DiskState::Invalid));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn disk_states_keep_the_measured_window_and_null_failed_rates() {
        let now = Instant::now();
        let fixture = |disks, disks_at| Snapshot {
            gauges: Stats::default(),
            cpu: None,
            swap: [None; 2],
            swap_at: now,
            disks,
            disks_at,
        };
        let then = now + std::time::Duration::from_millis(1234);
        let first = fixture(Ok(Disks::from([("vda".into(), [1, 1])])), now);
        let idle = summarize(&first, &fixture(first.disks.clone(), then));
        assert_eq!(idle.disk_state, DiskState::Ready);
        assert_eq!((idle.read_mib_s, idle.write_mib_s), (Some(0.), Some(0.)));
        let empty = summarize(
            &fixture(Ok(Disks::new()), now),
            &fixture(Ok(Disks::new()), then),
        );
        assert_eq!(empty.disk_state, DiskState::NoDevices);
        for (input, state) in [
            (
                Err(io::Error::from(io::ErrorKind::NotFound).into()),
                DiskState::Missing,
            ),
            (
                Err(io::Error::from(io::ErrorKind::PermissionDenied).into()),
                DiskState::Denied,
            ),
            (
                Err(io::Error::from(io::ErrorKind::InvalidData).into()),
                DiskState::Invalid,
            ),
            (Ok(Disks::new()), DiskState::Changed),
            (Ok(Disks::from([("vda".into(), [0, 2])])), DiskState::Reset),
            (
                Ok(Disks::from([("vda".into(), [u64::MAX, 2])])),
                DiskState::Invalid,
            ),
        ] {
            let s = summarize(&first, &fixture(input, then));
            assert_eq!(s.disk_sample_ms, 1234);
            assert_eq!(s.disk_state, state);
            assert_eq!((s.read_mib_s, s.write_mib_s), (None, None));
        }
    }

    #[test]
    fn pressure_availability_describes_only_the_observed_files() {
        let mut s = Stats::default();
        let zero = || Ok("some avg10=0.00 avg60=1.00".into());
        let missing = || Err(io::ErrorKind::NotFound.into());
        let denied = || Err(io::ErrorKind::PermissionDenied.into());
        let malformed = || Ok("some avg10=NaN".into());
        pressure(&mut s, [zero(), zero(), zero()]);
        assert_eq!(s.psi_state, PsiState::Ready);
        assert_eq!(
            (s.cpu_psi, s.io_psi, s.mem_psi),
            (Some(0.), Some(0.), Some(0.))
        );
        pressure(&mut s, [missing(), zero(), denied()]);
        assert_eq!(s.psi_state, PsiState::Partial);
        assert_eq!((s.cpu_psi, s.io_psi, s.mem_psi), (None, Some(0.), None));
        for (files, expected) in [
            ([missing(), missing(), missing()], PsiState::Missing),
            ([denied(), missing(), denied()], PsiState::Denied),
            ([malformed(), missing(), missing()], PsiState::Invalid),
        ] {
            pressure(&mut s, files);
            assert_eq!(s.psi_state, expected);
            assert_eq!((s.cpu_psi, s.io_psi, s.mem_psi), (None, None, None));
        }
    }
}
