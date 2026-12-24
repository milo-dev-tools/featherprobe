//! v1.1 packages have a separate, pinned public key. A digest-indexed receipt
//! keeps the old pair valid until the verified binary is atomically switched.
use super::{
    hex, protected_file, transfer, trusted_dir, unlink_checked, verify_signature, version,
    Artifact, Asset, Download, GitHubRelease, InstallError, InstallResult, Previous, Result, Temp,
    ARCH, DENIED, FAILED, INVALID, MAX_BYTES,
};
use crate::plugins::benchmark;
use crate::plugins::descriptor::{parse, valid_id, Descriptor, MAX_DESCRIPTOR};
use ring::digest;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::ffi::CString;
use std::fs::{self, File, Permissions};
use std::io::{Read, Write};
use std::os::unix::{
    fs::{MetadataExt, PermissionsExt},
    io::AsRawFd,
};

const KEY: &str = include_str!("../../../../../plugins/generic-release-key.hex");
const PREFIX: &[u8] = b"featherprobe-plugin-v1.1\n";

fn filename(id: &str) -> Result<CString> {
    if !valid_id(id) {
        return Err("unsupported_version");
    }
    CString::new(id).map_err(|_| INVALID)
}

fn receipt(id: &str, hash: &str) -> CString {
    CString::new(format!(".{id}-{hash}.v11")).expect("validated ID and digest")
}

fn platform() -> String {
    format!("linux-{ARCH}")
}

fn descriptor_hash(data: &[u8]) -> String {
    digest::digest(&digest::SHA256, data)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn signed_descriptor(data: &[u8], sig: &str) -> InstallResult<Descriptor> {
    if data.len() > MAX_DESCRIPTOR {
        return Err(InstallError::Verification("size_mismatch"));
    }
    verify_signature(KEY, &[PREFIX, data].concat(), sig)?;
    let desc = Descriptor::new(parse(data)?)?;
    for (name, item) in desc.manifest()["artifacts"].as_object().ok_or(INVALID)? {
        if name == "macos-aarch64" && item.get("signature").is_none() {
            if item.as_object().map(|o| o.len()) != Some(2)
                || !item["bytes"]
                    .as_u64()
                    .is_some_and(|n| (1..=MAX_BYTES).contains(&n))
            {
                return Err(INVALID.into());
            }
            hex::<32>(item["sha256"].as_str().ok_or(INVALID)?)?;
        } else {
            let artifact: Artifact = serde_json::from_value(item.clone()).map_err(|_| INVALID)?;
            artifact.verify(KEY, desc.id(), desc.version(), name)?;
        }
    }
    Ok(desc)
}

pub(super) struct Package {
    desc: Descriptor,
    bytes: Vec<u8>,
}

pub(super) fn check_request(msg: &Value) -> InstallResult<()> {
    let id = msg["plugin"].as_str().ok_or(INVALID)?;
    filename(id)?;
    let target = msg["version"].as_str().ok_or(INVALID)?;
    version(target)?;
    hex::<32>(msg["descriptor_sha256"].as_str().ok_or(INVALID)?)?;
    let release: Artifact = serde_json::from_value(msg["release"].clone()).map_err(|_| INVALID)?;
    release.verify(KEY, id, target, &platform())
}

impl Package {
    fn from_bytes(msg: &Value, raw: &[u8], sig: &[u8]) -> InstallResult<Self> {
        if descriptor_hash(raw) != msg["descriptor_sha256"] {
            return Err(InstallError::Verification("descriptor_mismatch"));
        }
        let sig = sig.strip_suffix(b"\n").unwrap_or(sig);
        let desc = signed_descriptor(
            raw,
            std::str::from_utf8(sig)
                .map_err(|_| InstallError::Verification("signature_invalid"))?,
        )?;
        if msg["plugin"] != desc.id()
            || msg["version"] != desc.version()
            || msg["release"] != desc.manifest()["artifacts"][platform()]
        {
            return Err(InstallError::Verification("descriptor_mismatch"));
        }
        Ok(Self {
            desc,
            bytes: [sig, b"\n", raw].concat(),
        })
    }
}

fn small(release: &GitHubRelease, asset: Asset, limit: usize) -> InstallResult<Vec<u8>> {
    let mut bytes = Vec::new();
    release
        .fetch(asset, 8)?
        .body_mut()
        .as_reader()
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| InstallError::Download("transfer_interrupted"))?;
    if bytes.len() > limit {
        return Err(InstallError::Verification("size_mismatch"));
    }
    Ok(bytes)
}

pub(super) fn download(msg: &Value, temp: &mut Temp) -> InstallResult<Package> {
    check_request(msg)?;
    let id = msg["plugin"].as_str().ok_or(INVALID)?;
    let release = GitHubRelease::new(id, msg["version"].as_str().ok_or(INVALID)?)?;
    let raw = small(&release, Asset::Descriptor, MAX_DESCRIPTOR)?;
    let sig = small(&release, Asset::Signature, 129)?;
    let package = Package::from_bytes(msg, &raw, &sig)?;
    let artifact: Artifact = serde_json::from_value(msg["release"].clone()).map_err(|_| INVALID)?;
    let mut response = release.fetch(Asset::Binary, 28)?;
    transfer(temp, &artifact, response.body_mut().as_reader())?;
    Ok(package)
}

struct Installed {
    file: File,
    snapshot: Previous,
    desc: Descriptor,
}

fn inspect(dir: &File, id: &str) -> Result<Installed> {
    let mut file = protected_file(dir, &filename(id)?)?;
    let stat = file.metadata().map_err(|_| DENIED)?;
    let hash = crate::plugins::file_hash(&mut file)?;
    let mut data = Vec::new();
    protected_file(dir, &receipt(id, &hash))?
        .take((MAX_DESCRIPTOR + 130) as u64)
        .read_to_end(&mut data)
        .map_err(|_| INVALID)?;
    if data.get(128) != Some(&b'\n') {
        return Err(INVALID);
    }
    let raw = &data[129..];
    let desc = signed_descriptor(raw, std::str::from_utf8(&data[..128]).map_err(|_| INVALID)?)
        .map_err(InstallError::code)?;
    let item = &desc.manifest()["artifacts"][platform()];
    if desc.id() != id || item["bytes"] != stat.len() || item["sha256"] != hash {
        return Err(INVALID);
    }
    let snapshot = Previous {
        dev: stat.dev(),
        ino: stat.ino(),
        enabled: stat.mode() & 1 != 0,
        hash,
        descriptor_sha256: Some(descriptor_hash(raw)),
    };
    Ok(Installed {
        file,
        snapshot,
        desc,
    })
}

pub(super) enum Check<'a> {
    Request(&'a Value),
    Package(&'a Descriptor),
}

pub(super) fn previous(
    dir: &File,
    update: bool,
    id: &str,
    target: &str,
    check: Check<'_>,
) -> Result<Option<Previous>> {
    if !update {
        return match protected_file(dir, &filename(id)?) {
            Err("not_installed") => Ok(None),
            Ok(_) => Err("already_installed"),
            Err(e) => Err(e),
        };
    }
    let old = inspect(dir, id)?;
    if old.desc.version() == target {
        return Err("already_current");
    }
    if version(old.desc.version())? > version(target)? {
        return Err("unsupported_version");
    }
    match check {
        Check::Request(msg) if id == benchmark::ID => {
            // At commit the same snapshot, including its signed descriptor
            // digest, is required. A swapped local version cannot reuse this grant.
            benchmark::check_upgrade(Some(old.desc.version()), target, msg)?;
        }
        Check::Request(_) => (),
        // Replacing a receipt in place would break atomic rollback if the
        // executable never changed. Its name includes the program digest.
        Check::Package(desc) => {
            if !old.desc.allows_update(desc)
                || desc.manifest()["artifacts"][platform()]["sha256"] == old.snapshot.hash
            {
                return Err(DENIED);
            }
        }
    }
    Ok(Some(old.snapshot))
}

fn forget(dir: &File, id: &str, hash: &str) {
    let name = receipt(id, hash);
    if let Ok(old) = protected_file(dir, &name) {
        let _ = unlink_checked(dir, &name, &old);
    }
}

pub(super) fn commit(job: &Download, dir: &File, temp: &mut Temp, package: Package) -> Result<()> {
    trusted_dir(dir)?;
    let here = dir.metadata().map_err(|_| DENIED)?;
    let original = temp.dir.metadata().map_err(|_| DENIED)?;
    let id = &job.plugin;
    let update = job.before.is_some();
    if (here.dev(), here.ino()) != (original.dev(), original.ino())
        || package.desc.id() != id
        || package.desc.version() != job.version
        || previous(dir, update, id, &job.version, Check::Package(&package.desc))? != job.before
    {
        return Err(DENIED);
    }
    let hash = package.desc.manifest()["artifacts"][platform()]["sha256"]
        .as_str()
        .ok_or(INVALID)?;
    let mut metadata = Temp::new(dir, &job.request_id, "descriptor")?;
    metadata
        .file
        .write_all(&package.bytes)
        .map_err(|_| FAILED)?;
    metadata.publish(&receipt(id, hash), 0o644, true)?;
    dir.sync_all().map_err(|_| FAILED)?;
    let mode = if job.before.as_ref().is_some_and(|p| p.enabled) {
        0o755
    } else {
        0o644
    };
    if let Err(e) = temp.publish(&filename(id)?, mode, update) {
        forget(dir, id, hash);
        return Err(e);
    }
    if let Some(old) = &job.before {
        forget(dir, id, &old.hash);
    }
    dir.sync_all().map_err(|_| FAILED)
}

fn matching(dir: &File, msg: &Value) -> Result<Installed> {
    let pkg = inspect(dir, msg["plugin"].as_str().ok_or(INVALID)?)?;
    if msg["version"] != pkg.desc.version() {
        return Err("unsupported_version");
    }
    if msg["descriptor_sha256"].as_str() != pkg.snapshot.descriptor_sha256.as_deref() {
        return Err(INVALID);
    }
    Ok(pkg)
}

// Optional components may be staged while a fresh install is disabled.
// Verify the same signed package, without handing out an executable.
pub(super) fn verify_installed(dir: &File, msg: &Value) -> Result<()> {
    matching(dir, msg).map(|_| ())
}

pub(in crate::plugins) fn executable(msg: &Value) -> Result<(File, Descriptor)> {
    let installed = matching(&super::super::open_plugin_dir()?, msg)?;
    if !installed.snapshot.enabled {
        return Err("disabled");
    }
    Ok((installed.file, installed.desc))
}

pub(in crate::plugins::management) fn apply(dir: &File, msg: &Value, action: &str) -> Result<()> {
    let current = matching(dir, msg)?;
    let id = current.desc.id();
    match action {
        "enable" | "disable" => {
            let mode = if action == "enable" { 0o755 } else { 0o644 };
            current
                .file
                .set_permissions(Permissions::from_mode(mode))
                .map_err(|_| DENIED)?;
            current.file.sync_all().map_err(|_| FAILED)
        }
        "uninstall" => {
            unlink_checked(dir, &filename(id)?, &current.file)?;
            forget(dir, id, &current.snapshot.hash);
            dir.sync_all().map_err(|_| FAILED)
        }
        _ => Err("invalid_params"),
    }
}

type Stamp = (u64, u64, i64, i64);
fn stamp(dir: &File, name: &std::ffi::CStr) -> Option<Stamp> {
    let m = protected_file(dir, name).ok()?.metadata().ok()?;
    Some((m.dev(), m.ino(), m.ctime(), m.ctime_nsec()))
}

#[derive(PartialEq)]
struct Entry {
    program: Stamp,
    signature: Stamp,
    hash: String,
    item: Value,
}

#[derive(Default)]
pub(in crate::plugins) struct Inventory(BTreeMap<String, Entry>);
impl Inventory {
    pub(in crate::plugins) fn entries(&self) -> impl Iterator<Item = Value> + '_ {
        self.0.values().map(|entry| entry.item.clone())
    }

    fn entry(&self, dir: &File, id: &str) -> Option<Entry> {
        let program = stamp(dir, &filename(id).ok()?)?;
        let installed = inspect(dir, id).ok()?;
        let old = installed.snapshot;
        let signature = stamp(dir, &receipt(id, &old.hash))?;
        let item = json!({"id":id,"enabled":old.enabled,"version":installed.desc.version(),
            "schema_version":1,"descriptor_sha256":old.descriptor_sha256});
        Some(Entry {
            program,
            signature,
            hash: old.hash,
            item,
        })
    }

    pub(in crate::plugins) fn refresh(&mut self) -> bool {
        let mut changed = false;
        let mut found = std::collections::HashSet::new();
        if let Ok(dir) = super::super::open_plugin_dir() {
            if let Ok(files) = fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd())) {
                for file in files.flatten() {
                    let Ok(id) = file.file_name().into_string() else {
                        continue;
                    };
                    if !valid_id(&id) {
                        continue;
                    }
                    let Some(name) = filename(&id).ok() else {
                        continue;
                    };
                    let unchanged = self.0.get(&id).is_some_and(|e| {
                        stamp(&dir, &name) == Some(e.program)
                            && stamp(&dir, &receipt(&id, &e.hash)) == Some(e.signature)
                    });
                    if !unchanged {
                        let Some(entry) = self.entry(&dir, &id) else {
                            continue;
                        };
                        self.0.insert(id.clone(), entry);
                        changed = true;
                    }
                    found.insert(id);
                }
            }
        }
        let len = self.0.len();
        self.0.retain(|id, _| found.contains(id));
        changed || self.0.len() != len
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::{Guard, Runner};
    use std::os::unix::fs::DirBuilderExt;
    use std::time::{Duration, Instant};
    // Retain the immutable list/coverage contract as a regression fixture.
    // Signature and lifecycle tests below exercise the current release.
    const SNAPSHOT: &[u8] =
        include_bytes!("../../../../../server/public/plugins/load/0.1.0/plugin.json");
    const SNAPSHOT_REPORT: &[u8] =
        include_bytes!("../../../../../docs/plugin-v1.1/template/report.example.json");
    const RAW: &[u8] = include_bytes!("../../../../../plugins/load/plugin.json");
    const SIG: &[u8] = include_bytes!("../../../../../plugins/load/plugin.json.sig");
    #[cfg(target_arch = "aarch64")]
    const BINARY: &[u8] =
        include_bytes!("../../../../../plugins/load/dist/featherprobe-load-linux-aarch64");
    #[cfg(target_arch = "x86_64")]
    const BINARY: &[u8] =
        include_bytes!("../../../../../plugins/load/dist/featherprobe-load-linux-x86_64");

    fn request() -> Value {
        let doc = parse(RAW).unwrap();
        let manifest = &doc["manifest"];
        json!({"type":"plugin_manage","protocol_version":1,"request_id":"12345678-dada-4000-b000-123456789abc",
            "plugin":manifest["id"],"action":"install","version":manifest["version"],
            "descriptor_sha256":descriptor_hash(RAW),"release":manifest["artifacts"][platform()]})
    }

    #[test]
    fn verifies_both_signatures_and_exact_bytes() {
        let mut req = request();
        check_request(&req).unwrap();
        Package::from_bytes(&req, RAW, SIG).unwrap();
        assert_eq!(descriptor_hash(BINARY), req["release"]["sha256"]);
        assert!(matches!(
            Package::from_bytes(&req, RAW, &[b'0'; 128]),
            Err(InstallError::Verification("signature_invalid"))
        ));
        let changed = [RAW, b" "].concat();
        assert!(matches!(
            Package::from_bytes(&req, &changed, SIG),
            Err(InstallError::Verification("descriptor_mismatch"))
        ));
        req["descriptor_sha256"] = descriptor_hash(&changed).into();
        assert!(matches!(
            Package::from_bytes(&req, &changed, SIG),
            Err(InstallError::Verification("signature_invalid"))
        ));
        let mut req = request();
        req["release"]["bytes"] = json!(101);
        assert!(Package::from_bytes(&req, RAW, SIG).is_err());
        assert_eq!(
            check_request(&req),
            Err(InstallError::Verification("signature_invalid"))
        );
        for id in [
            "featherprobe-media",
            "featherprobe-../bin",
            "featherprobe-name%20",
            "featherprobe--bad",
            "featherprobe-Test",
            "featherprobe-test-",
        ] {
            assert!(filename(id).is_err());
        }
    }

    #[test]
    fn management_is_opt_in_and_not_an_arbitrary_command() {
        let mut runner = Runner::new("ws://localhost/ws/agent");
        let mut guard = Guard::default();
        let mut hello = Value::Null;
        runner.advertise(&mut hello);
        assert!(hello["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "plugin_generic_v1"));
        let mut msg = request();
        let reply = runner.handle(&msg, &mut guard).unwrap();
        assert_eq!(reply["plugin"], msg["plugin"]);
        assert_eq!(reply["code"], "install_disabled");
        msg["url"] = json!("https://other.invalid/download");
        assert_eq!(
            runner.handle(&msg, &mut guard).unwrap()["code"],
            "invalid_params"
        );
        assert!(runner
            .handle_wire(
                br#"{"type":"plugin_run","params":{"a":2,"\u0061":3}}"#,
                &mut guard
            )
            .is_none());
    }

    #[test]
    fn parameters_fields_and_coverage() {
        let mut doc = parse(SNAPSHOT).unwrap();
        let spec = &mut doc["manifest"]["parameters"];
        spec["sample_count"] = json!({"type":"integer","minimum":1,"maximum":3,"default":1});
        spec["family"] = json!({"type":"enum","choices":["ipv4","ipv6"],"default":"ipv6"});
        let desc = Descriptor::new(doc).unwrap();
        let (argv, params) = desc.arguments(&json!({"windows":["15","5"]})).unwrap();
        assert_eq!(
            argv,
            [
                "--json",
                "--family",
                "ipv6",
                "--sample-count",
                "1",
                "--windows",
                "15,5"
            ]
        );
        for bad in [
            json!({"windows":["1","1"]}),
            json!({"windows":[]}),
            json!({"sample_count":"2"}),
            json!({"family":"--version"}),
            json!({"windows":["1,5"]}),
            json!({"arg":"oops"}),
        ] {
            assert!(desc.arguments(&bad).is_err());
        }
        let report = SNAPSHOT_REPORT;
        let defaults = desc.arguments(&json!({})).unwrap().1;
        let mut r = desc.report(report, &defaults).unwrap();
        assert!(desc.report(report, &params).is_err());
        assert!(desc.report(&report[..report.len() - 1], &defaults).is_err());
        r["results"].as_array_mut().unwrap().reverse();
        r["results"].as_array_mut().unwrap().pop();
        let line = |v: &Value| format!("{v}\n");
        desc.report(line(&r).as_bytes(), &params).unwrap();
        for (field, bad) in [
            ("extra", json!(0)),
            ("status", json!("invalid")),
            ("load", json!(false)),
            ("window_min", json!(5)),
            ("load", json!(-1)),
        ] {
            let mut wrong = r.clone();
            wrong["results"][0][field] = bad;
            assert!(desc.report(line(&wrong).as_bytes(), &params).is_err());
        }
    }

    #[test]
    fn diagnostics_stay_within_snapshot_policy_and_reject_stale_inputs() {
        let old = Descriptor::new(parse(SNAPSHOT).unwrap()).unwrap();
        let desc = Descriptor::new(parse(RAW).unwrap()).unwrap();
        assert_eq!(old.id(), desc.id());
        assert!(old.allows_update(&desc));
        let (argv, params) = desc
            .arguments(&json!({"seconds":1,"processes":"top"}))
            .unwrap();
        assert_eq!(argv, ["--json", "--processes", "top", "--seconds", "1"]);
        assert!(desc.arguments(&json!({"processes":"summary"})).is_ok());
        for bad in [
            json!({"windows":["15","1"]}),
            json!({"seconds":"1"}),
            json!({"seconds":0}),
            json!({"processes":"all"}),
        ] {
            assert!(desc.arguments(&bad).is_err());
        }
        assert!(desc.report(SNAPSHOT_REPORT, &params).is_err());
        let report = include_bytes!("../../../../../plugins/load/report.example.json");
        let mut data = desc.report(report, &params).unwrap();
        data["results"][1] = data["results"][0].clone();
        assert!(desc
            .report(format!("{data}\n").as_bytes(), &params)
            .is_err());
    }

    #[test]
    fn icmp_requires_new_agent_and_separate_permission() {
        use crate::plugins::restrict::Network;
        let mut v = parse(RAW).unwrap();
        let original = Descriptor::new(v.clone()).unwrap();
        assert!(matches!(original.network(), Network::None));
        v["manifest"]["permissions"] = json!(["network.icmp"]);
        v["manifest"]["category"] = json!("network");
        v["metadata"]["min_agent_version"] = json!("0.5.99");
        assert!(matches!(Descriptor::new(v.clone()), Err(DENIED)));
        v["metadata"]["min_agent_version"] = json!("0.6.0");
        let ping = Descriptor::new(v.clone()).unwrap();
        assert!(matches!(ping.network(), Network::Icmp));
        assert!(!original.allows_update(&ping));
        v["manifest"]["category"] = json!("system");
        assert!(matches!(Descriptor::new(v.clone()), Err(DENIED)));
        v["manifest"]["category"] = json!("network");
        for other in ["system.read", "network.https"] {
            v["manifest"]["permissions"] = json!([other, "network.icmp"]);
            assert!(matches!(Descriptor::new(v.clone()), Err(DENIED)));
        }
        v["manifest"]["permissions"] = json!(["network.https"]);
        let https = Descriptor::new(v).unwrap();
        assert!(matches!(https.network(), Network::Https));
        assert!(!https.allows_update(&ping));
        assert!(!ping.allows_update(&https));
    }

    #[test]
    fn policy_and_upgrade_checks() {
        let original = Descriptor::new(parse(RAW).unwrap()).unwrap();
        let mut v = parse(RAW).unwrap();
        v["manifest"]["permissions"] = json!(["system.read", "network.https"]);
        assert!(!original.allows_update(&Descriptor::new(v.clone()).unwrap()));
        v["manifest"]["permissions"] = json!(["network.bulk"]);
        assert!(matches!(Descriptor::new(v), Err(DENIED)));
        let mut v = parse(RAW).unwrap();
        v["manifest"]["limits"]["memory_mib"] = json!(32);
        assert!(!original.allows_update(&Descriptor::new(v.clone()).unwrap()));
        v["manifest"]["limits"]["memory_mib"] = json!(512);
        assert!(matches!(Descriptor::new(v), Err(DENIED)));
        let mut v = parse(RAW).unwrap();
        v["metadata"]["min_agent_version"] = json!("100.0.0");
        assert!(matches!(Descriptor::new(v), Err("unsupported_version")));
        let mut v = parse(RAW).unwrap();
        v["views"][0]["columns"] = json!(["not_here"]);
        assert!(Descriptor::new(v).is_err());
    }

    #[test]
    #[ignore = "offline disposable VM with signed benchmark fixtures in /upgrade"]
    fn signed_benchmark_upgrade_in_offline_vm() {
        use crate::plugins::benchmark::{ID, LEGACY, WITH_DEEP, WITH_NETWORK, WITH_RANDOM};
        assert_eq!(std::env::var("FP_OFFLINE_BENCHMARK").as_deref(), Ok("1"));
        // All files are fixtures in a temporary VM, never the live plugin dir.
        let dir = File::open("/upgrade/installed").unwrap();
        let old = inspect(&dir, ID).unwrap();
        let raw = fs::read("/upgrade/plugin.json").unwrap();
        let sig = fs::read("/upgrade/plugin.json.sig").unwrap();
        let manifest = &parse(&raw).unwrap()["manifest"];
        let target = manifest["version"].as_str().unwrap();
        assert!(matches!(
            (old.desc.version(), target),
            (LEGACY, WITH_NETWORK | WITH_RANDOM | WITH_DEEP)
                | (WITH_NETWORK, WITH_RANDOM | WITH_DEEP)
                | (WITH_RANDOM, WITH_DEEP)
        ));
        let token = "12345678-dada-4000-b000-123456789abc";
        let mut msg = json!({"type":"plugin_manage","protocol_version":1,"request_id":token,
            "plugin":ID,"action":"update","version":target,
            "descriptor_sha256":descriptor_hash(&raw), "release":manifest["artifacts"][platform()]});
        check_request(&msg).unwrap();
        if old.desc.version() == LEGACY || target == WITH_DEEP {
            assert!(matches!(
                previous(&dir, true, ID, target, Check::Request(&msg)),
                Err("confirmation_required")
            ));
            if target == WITH_DEEP {
                msg["approved_permissions"] = json!(["network.bulk"]);
                assert!(matches!(
                    previous(&dir, true, ID, target, Check::Request(&msg)),
                    Err("confirmation_required")
                ));
                msg["approved_permissions"] = if old.desc.version() == LEGACY {
                    json!(["network.bulk", "cpu.multithread"])
                } else {
                    json!(["cpu.multithread"])
                };
            } else {
                msg["approved_permissions"] = json!(["network.bulk"]);
            }
        } else {
            let mut extra = msg.clone();
            extra["approved_permissions"] = json!(["network.bulk"]);
            assert!(matches!(
                previous(&dir, true, ID, target, Check::Request(&extra)),
                Err("invalid_params")
            ));
        }
        let pkg = Package::from_bytes(&msg, &raw, &sig).unwrap();
        let job = Download {
            request_id: token.into(),
            plugin: ID.into(),
            version: target.into(),
            action: "update".into(),
            before: previous(&dir, true, ID, target, Check::Request(&msg)).unwrap(),
            deadline: Instant::now() + Duration::from_secs(60),
            rx: std::sync::mpsc::sync_channel(1).1,
        };
        let mut temp = Temp::new(&dir, token, "bin").unwrap();
        let artifact: Artifact = serde_json::from_value(msg["release"].clone()).unwrap();
        transfer(&mut temp, &artifact, File::open("/upgrade/binary").unwrap()).unwrap();
        commit(&job, &dir, &mut temp, pkg).unwrap();
        let updated = matching(&dir, &msg).unwrap();
        assert_eq!(updated.snapshot.enabled, old.snapshot.enabled);
        assert_eq!(updated.desc.version(), target);
        assert_eq!(fs::read_dir("/upgrade/installed").unwrap().count(), 2);
    }

    #[test]
    #[ignore = "root-owned isolated scratch volume and /proc in a Linux VM"]
    fn failed_update_retains_verified_binary_receipt_and_enabled_state() {
        let path = std::env::temp_dir().join(format!("np-update-{}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
        let dir = File::open(&path).unwrap();
        trusted_dir(&dir).unwrap();
        super::super::super::SCRATCH.with(|s| *s.borrow_mut() = Some(dir.try_clone().unwrap()));
        let req = request();
        let id = req["plugin"].as_str().unwrap();
        let token = req["request_id"].as_str().unwrap();
        let program = path.join(id);
        fs::write(&program, BINARY).unwrap();
        let record = receipt(id, &descriptor_hash(BINARY));
        fs::write(
            path.join(record.to_str().unwrap()),
            Package::from_bytes(&req, RAW, SIG).unwrap().bytes,
        )
        .unwrap();
        let artifact: Artifact = serde_json::from_value(req["release"].clone()).unwrap();
        let mut corrupted = BINARY.to_vec();
        corrupted[0] ^= 1;
        for (mode, enabled) in [(0o644, false), (0o755, true)] {
            fs::set_permissions(&program, Permissions::from_mode(mode)).unwrap();
            let mut runner = Runner::new("");
            runner.install_authorized = true;
            let old = matching(&dir, &req).unwrap().snapshot;
            for (reader, expected) in [
                (
                    Box::new(&BINARY[..BINARY.len() - 1]) as Box<dyn Read>,
                    InstallError::Verification("size_mismatch"),
                ),
                (
                    Box::new(corrupted.as_slice()),
                    InstallError::Verification("digest_mismatch"),
                ),
                // A directory FD fails reads with EISDIR. No real network is used.
                (
                    Box::new(dir.try_clone().unwrap()),
                    InstallError::Download("transfer_interrupted"),
                ),
            ] {
                let (tx, rx) = std::sync::mpsc::sync_channel(1);
                runner.download = Some(Download {
                    request_id: token.into(),
                    plugin: id.into(),
                    version: "0.2.2".into(),
                    action: "update".into(),
                    before: previous(&dir, true, id, "0.2.2", Check::Request(&req)).unwrap(),
                    deadline: Instant::now() + Duration::from_secs(60),
                    rx,
                });
                let mut temp = Temp::new(&dir, token, "bin").unwrap();
                let failure = transfer(&mut temp, &artifact, reader).unwrap_err();
                drop(temp);
                assert_eq!(failure, expected);
                tx.send(Err(failure)).unwrap();
                let reply = runner.poll().unwrap();
                assert_eq!(reply["ok"], false);
                assert_eq!(reply["code"], expected.code());
                assert_eq!(reply["diagnostic"], expected.diagnostic().unwrap());
                let entry = &reply["plugins"][0];
                assert_eq!(entry["id"], id);
                assert_eq!(entry["enabled"], enabled);
                assert_eq!(entry["version"], req["version"]);
                assert_eq!(entry["descriptor_sha256"], req["descriptor_sha256"]);
                assert!(matching(&dir, &req).unwrap().snapshot == old);
                assert_eq!(fs::read_dir(&path).unwrap().count(), 2);
            }
        }
        super::super::super::SCRATCH.with(|s| *s.borrow_mut() = None);
        fs::remove_dir_all(path).unwrap();
    }

    #[test]
    #[ignore = "requires root, executable scratch volume, and /proc on Linux"]
    fn signed_load_lifecycle() {
        let path = std::env::temp_dir().join(format!("np-load-test-{}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
        let dir = File::open(&path).unwrap();
        trusted_dir(&dir).unwrap();
        super::super::super::SCRATCH.with(|s| *s.borrow_mut() = Some(dir.try_clone().unwrap()));
        let mut runner = Runner::new("");
        let mut guard = Guard::default();
        runner.install_authorized = true;
        let mut msg = request();
        let id = msg["plugin"].as_str().unwrap().to_owned();
        let token = msg["request_id"].as_str().unwrap().to_owned();
        let target = msg["version"].as_str().unwrap().to_owned();
        let artifact: Artifact = serde_json::from_value(msg["release"].clone()).unwrap();
        let package = Package::from_bytes(&msg, RAW, SIG).unwrap();
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let before = previous(&dir, false, &id, &target, Check::Request(&msg)).unwrap();
        runner.download = Some(Download {
            request_id: token.clone(),
            plugin: id.clone(),
            version: target.clone(),
            action: "install".into(),
            before,
            deadline: Instant::now() + Duration::from_secs(60),
            rx,
        });
        let mut temp = Temp::new(&dir, &token, "bin").unwrap();
        transfer(&mut temp, &artifact, BINARY).unwrap();
        tx.send(Ok((temp, super::super::Staged::Generic(package))))
            .unwrap();
        let receipt = runner.poll().unwrap();
        assert_eq!(receipt["ok"], true, "{receipt}");
        assert!(receipt["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["id"] == id
                && e["enabled"] == false
                && e["descriptor_sha256"] == msg["descriptor_sha256"]));
        assert!(matches!(
            previous(&dir, true, &id, &target, Check::Request(&msg)),
            Err("already_current")
        ));
        assert!(matches!(
            previous(&dir, true, &id, "0.0.1", Check::Request(&msg)),
            Err("unsupported_version")
        ));
        let mut run = json!({"type":"plugin_run","protocol_version":1,"run_id":"test-load-01",
            "plugin":id,"version":target,"descriptor_sha256":msg["descriptor_sha256"],
            "timeout_sec":5,"params":{"seconds":1,"processes":"top"}});
        assert_eq!(runner.handle(&run, &mut guard).unwrap()["code"], "disabled");
        msg.as_object_mut().unwrap().remove("release");
        let manage = |n, action: &str, runner: &mut Runner, guard: &mut Guard| {
            let mut change = msg.clone();
            change["request_id"] = format!("12345678-dada-4000-b000-{n:012}").into();
            change["action"] = action.into();
            let reply = runner.handle(&change, guard).unwrap();
            assert_eq!(reply["ok"], true, "{reply}");
        };
        manage(1, "enable", &mut runner, &mut guard);
        let mut wrong = run.clone();
        wrong["descriptor_sha256"] = json!("f".repeat(64));
        assert_eq!(runner.handle(&wrong, &mut guard).unwrap()["code"], INVALID);
        let started = runner.handle(&run, &mut guard).unwrap();
        assert_eq!(started["type"], "plugin_started", "{started}");
        assert_eq!(started["plugin"], id);
        assert!(runner.handle(&run, &mut guard).is_none());
        let reply = loop {
            if let Some(v) = runner.poll() {
                break v;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(reply["type"], "plugin_result", "{reply}");
        let rows = reply["report"]["results"].as_array().unwrap();
        assert!((25..=45).contains(&rows.len()));
        assert_eq!(rows[0]["kind"], "cores");
        assert_eq!(rows[0]["rank"], 0);
        assert!(rows[0]["pid"].is_null() && rows[0]["name"].is_null());
        assert!(rows[0]["value"].is_number() || rows[0]["value"].is_null());
        for row in &rows[25..] {
            assert!(matches!(row["kind"].as_str(), Some("cpu_top" | "rss_top")));
            assert!((1..=10).contains(&row["rank"].as_u64().unwrap()));
        }
        run["run_id"] = "test-load-02".into();
        assert_eq!(
            runner.handle(&run, &mut guard).unwrap()["code"],
            "rate_limited"
        );
        manage(2, "disable", &mut runner, &mut guard);
        assert!(!inspect(&dir, &id).unwrap().snapshot.enabled);
        manage(3, "uninstall", &mut runner, &mut guard);
        assert_eq!(fs::read_dir(&path).unwrap().count(), 0);
        super::super::super::SCRATCH.with(|s| *s.borrow_mut() = None);
        fs::remove_dir(path).unwrap();
    }
}
