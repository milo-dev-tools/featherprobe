//! The control plane may select a signed release, never a URL, command or path.
//! Background work only stages a file. Only the owning live session can commit it.
pub(in crate::plugins) mod collector;
mod diagnostic;
pub(super) use diagnostic::InstallResult;
use diagnostic::{InstallError, Origin, ReleaseResolver};
pub(in crate::plugins) mod generic;
use super::{plugin_dir, protected_file, trusted_dir, unlink_checked, Result, DENIED, ID, MEDIA};
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::env::consts::ARCH;
use std::ffi::CString;
use std::fs::{File, Permissions};
use std::io::{Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::{Duration, Instant};
use ureq::http::{header::LOCATION, Response, Uri};

const INVALID: &str = "verification_failed";
const FAILED: &str = "install_failed";
const NETWORK: &str = "download_failed";
const KEY: &str = include_str!("../../../../plugins/media/release-key.hex");
pub(in crate::plugins) const MAX_BYTES: u64 = 4 * 1024 * 1024;

// A trusted WSS panel is still required for management. Its address never
// becomes a download origin and its credentials never enter the HTTP client.
pub(in crate::plugins) fn secure_panel(url: &str) -> bool {
    let Some(raw) = url
        .strip_prefix("wss://")
        .and_then(|s| s.strip_suffix("/ws/agent"))
    else {
        return false;
    };
    matches!(ARCH, "x86_64" | "aarch64")
        && !raw.contains(['@', '/', '?', '#'])
        && raw
            .parse::<ureq::http::uri::Authority>()
            .is_ok_and(|a| !a.host().is_empty())
}

pub(in crate::plugins) fn version(s: &str) -> Result<[u32; 3]> {
    let mut fields = s.split('.');
    let mut result = [0; 3];
    for n in &mut result {
        let v = fields.next().ok_or(INVALID)?;
        if v.len() > 9
            || (v.starts_with('0') && v.len() > 1)
            || !v.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(INVALID);
        }
        *n = v.parse().map_err(|_| INVALID)?;
    }
    if fields.next().is_some() {
        return Err(INVALID);
    }
    Ok(result)
}

fn hex<const N: usize>(s: &str) -> Result<[u8; N]> {
    if s.len() != 2 * N
        || !s
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
    {
        return Err(INVALID);
    }
    let mut result = [0; N];
    for (i, byte) in result.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).map_err(|_| INVALID)?;
    }
    Ok(result)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Artifact {
    bytes: u64,
    sha256: String,
    signature: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Release {
    version: String,
    release: Artifact,
}

impl Release {
    fn parse(msg: &Value) -> InstallResult<Self> {
        let release = Self {
            version: msg["version"].as_str().ok_or(INVALID)?.into(),
            release: serde_json::from_value(msg["release"].clone()).map_err(|_| INVALID)?,
        };
        release.verify()?;
        Ok(release)
    }

    fn verify(&self) -> InstallResult<()> {
        if version(&self.version)? < [0, 1, 0] {
            return Err(INVALID.into());
        }
        self.release
            .verify(KEY, ID, &self.version, &format!("linux-{ARCH}"))
    }
}

impl Artifact {
    fn verify(&self, key: &str, id: &str, version: &str, platform: &str) -> InstallResult<()> {
        let Artifact {
            bytes,
            sha256,
            signature,
        } = self;
        if !(1..=MAX_BYTES).contains(bytes) {
            return Err(INVALID.into());
        }
        hex::<32>(sha256)?;
        let payload =
            format!("featherprobe-release-v1\n{id}\n{version}\n1\n{platform}\n{bytes}\n{sha256}\n");
        verify_signature(key, payload.as_bytes(), signature)
    }
}

fn verify_signature(key: &str, data: &[u8], signature: &str) -> InstallResult<()> {
    let invalid = InstallError::Verification("signature_invalid");
    let bytes = hex::<64>(signature).map_err(|_| invalid)?;
    UnparsedPublicKey::new(&ED25519, hex::<32>(key.trim())?)
        .verify(data, &bytes)
        .map_err(|_| invalid)
}

// Receipts are indexed by digest so the existing binary and its signature
// remain valid even if the process exits between the two renames.
fn receipt(hash: &str) -> CString {
    CString::new(format!(".media-{hash}.json")).expect("SHA-256 hex")
}

pub(in crate::plugins) fn signed_version(hash: &str, bytes: u64) -> Result<String> {
    let dir = super::open_plugin_dir()?;
    let file = protected_file(&dir, &receipt(hash))?;
    let data: Release = serde_json::from_reader(file.take(1024)).map_err(|_| INVALID)?;
    if data.release.bytes != bytes || data.release.sha256 != hash {
        return Err(INVALID);
    }
    data.verify().map_err(InstallError::code)?;
    Ok(data.version)
}

pub(super) fn forget(dir: &File, hash: &str) {
    let path = receipt(hash);
    if let Ok(file) = protected_file(dir, &path) {
        let _ = unlink_checked(dir, &path, &file);
    }
}

struct Temp {
    dir: File,
    name: CString,
    file: File,
    pending: bool,
}

impl Temp {
    fn new(dir: &File, id: &str, suffix: &str) -> Result<Self> {
        let dir = dir.try_clone().map_err(|_| FAILED)?;
        let name = CString::new(format!(".media-{id}.{suffix}.tmp")).map_err(|_| DENIED)?;
        let flags =
            libc::O_CREAT | libc::O_EXCL | libc::O_RDWR | libc::O_CLOEXEC | libc::O_NOFOLLOW;
        let fd =
            unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags, 0o600 as libc::c_uint) };
        if fd < 0 {
            return Err(FAILED);
        }
        let file = unsafe { File::from_raw_fd(fd) };
        Ok(Self {
            dir,
            name,
            file,
            pending: true,
        })
    }
    fn publish(&mut self, dest: &std::ffi::CStr, mode: u32, replace: bool) -> Result<()> {
        let dir = self.dir.as_raw_fd();
        self.file
            .set_permissions(Permissions::from_mode(mode))
            .map_err(|_| FAILED)?;
        self.file.sync_all().map_err(|_| FAILED)?;
        let actual = protected_file(&self.dir, &self.name)?
            .metadata()
            .map_err(|_| DENIED)?;
        let expected = self.file.metadata().map_err(|_| DENIED)?;
        if actual.ino() != expected.ino() || actual.dev() != expected.dev() {
            return Err(DENIED);
        }
        let flags = if replace { 0 } else { libc::RENAME_NOREPLACE };
        if unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                dir,
                self.name.as_ptr(),
                dir,
                dest.as_ptr(),
                flags,
            )
        } != 0
        {
            return Err(FAILED);
        }
        self.pending = false;
        Ok(())
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        if self.pending {
            let _ = unlink_checked(&self.dir, &self.name, &self.file);
        }
    }
}

#[derive(PartialEq, Eq)]
struct Previous {
    dev: u64,
    ino: u64,
    enabled: bool,
    hash: String,
    descriptor_sha256: Option<String>,
}

fn previous(dir: &File, update: bool, target: &str) -> Result<Option<Previous>> {
    let file = match protected_file(dir, MEDIA) {
        Err("not_installed") if !update => return Ok(None),
        Ok(_) if !update => return Err("already_installed"),
        value => value?,
    };
    let known = crate::plugins::verify_media(file, false)?;
    let old = version(&known.version)?;
    if old == version(target)? {
        return Err("already_current");
    }
    if old > version(target)? {
        return Err("unsupported_version");
    }
    let meta = known.file.metadata().map_err(|_| DENIED)?;
    Ok(Some(Previous {
        dev: meta.dev(),
        ino: meta.ino(),
        enabled: meta.mode() & 1 != 0,
        hash: known.hash,
        descriptor_sha256: None,
    }))
}

fn transfer(temp: &mut Temp, release: &Artifact, reader: impl Read) -> InstallResult<()> {
    transfer_pinned(temp, release.bytes, &release.sha256, reader)
}

fn transfer_pinned(
    temp: &mut Temp,
    bytes: u64,
    sha256: &str,
    reader: impl Read,
) -> InstallResult<()> {
    let mut stream = reader.take(bytes + 1);
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = [0; 16384];
    let mut count = 0;
    loop {
        let n = stream
            .read(&mut buf)
            .map_err(|_| InstallError::Download("transfer_interrupted"))?;
        if n == 0 {
            break;
        }
        count += n as u64;
        if count > bytes {
            return Err(InstallError::Verification("size_mismatch"));
        }
        hash.update(&buf[..n]);
        temp.file.write_all(&buf[..n]).map_err(|_| FAILED)?;
    }
    if count != bytes {
        return Err(InstallError::Verification("size_mismatch"));
    }
    if hash.finish().as_ref() != hex::<32>(sha256)? {
        return Err(InstallError::Verification("digest_mismatch"));
    }
    Ok(())
}

enum Asset {
    Binary,
    Descriptor,
    Signature,
    SshCollector,
}

struct GitHubRelease<'a> {
    id: &'a str,
    tag: &'a str,
}

impl<'a> GitHubRelease<'a> {
    fn new(id: &'a str, tag: &'a str) -> Result<Self> {
        if id != ID && !crate::plugins::descriptor::valid_id(id) {
            return Err(INVALID);
        }
        version(tag)?;
        Ok(Self { id, tag })
    }

    fn url(&self, asset: Asset) -> String {
        let Self { id, tag } = self;
        let filename = match asset {
            Asset::Binary => format!("{id}-linux-{ARCH}"),
            Asset::Descriptor => "plugin.json".into(),
            Asset::Signature => "plugin.json.sig".into(),
            Asset::SshCollector => format!("featherprobe-ssh-summary-{ARCH}"),
        };
        format!(
            "https://github.com/milo-dev-tools/featherprobe/releases/download/{id}-v{tag}/{filename}"
        )
    }

    fn fetch(&self, asset: Asset, seconds: u64) -> InstallResult<Response<ureq::Body>> {
        let config = ureq::Agent::config_builder()
            .https_only(true)
            .proxy(None)
            .max_redirects(0)
            .build();
        let client = ureq::Agent::with_parts(
            config,
            ureq::unversioned::transport::DefaultConnector::default(),
            ReleaseResolver,
        );
        self.fetch_with(asset, Duration::from_secs(seconds), |url, remaining| {
            client
                .get(url)
                .header("Accept-Encoding", "identity")
                .config()
                .timeout_global(Some(remaining))
                .build()
                .call()
        })
    }

    // GitHub can return the asset directly or a temporary signed CDN URL.
    // Never log that URL. Start a fresh GET with no forwarded headers, and
    // debit both hops and the final body against one per-asset timeout.
    fn fetch_with<B>(
        &self,
        asset: Asset,
        budget: Duration,
        mut get: impl FnMut(&str, Duration) -> std::result::Result<Response<B>, ureq::Error>,
    ) -> InstallResult<Response<B>> {
        let start = Instant::now();
        let mut origin = Origin::GitHub;
        let mut response = get(&self.url(asset), budget).map_err(|e| origin.transport(e))?;
        if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            let blocked = InstallError::Download("redirect_blocked");
            let mut locations = response.headers().get_all(LOCATION).iter();
            let target = locations
                .next()
                .and_then(|v| v.to_str().ok())
                .ok_or(blocked)?;
            let uri = target.parse::<Uri>().map_err(|_| blocked)?;
            if locations.next().is_some()
                || target.contains(['#', '\\'])
                || uri.scheme_str() != Some("https")
                || !matches!(
                    uri.authority().map(|a| a.as_str()),
                    Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
                )
            {
                return Err(blocked);
            }
            let remaining = budget.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                return Err(InstallError::Download("github_timeout"));
            }
            origin = Origin::Cdn;
            response = get(target, remaining).map_err(|e| origin.transport(e))?;
        }
        if response.status() != 200 {
            return Err(origin.status(response.status().as_u16()));
        }
        Ok(response)
    }
}

enum Staged {
    Media(Release),
    Generic(generic::Package),
}

pub(in crate::plugins) struct Download {
    pub(super) request_id: String,
    pub(super) plugin: String,
    pub(super) version: String,
    pub(super) action: String,
    before: Option<Previous>,
    deadline: Instant,
    rx: Receiver<InstallResult<(Temp, Staged)>>,
}

impl Download {
    pub(super) fn start(msg: &Value, id: &str, action: &str) -> InstallResult<Self> {
        let dir = plugin_dir()?;
        let plugin = msg["plugin"].as_str().ok_or(INVALID)?;
        let version = msg["version"].as_str().ok_or(INVALID)?;
        let before = if plugin == ID {
            Release::parse(msg)?;
            previous(&dir, action == "update", version)?
        } else {
            generic::check_request(msg)?;
            generic::previous(
                &dir,
                action == "update",
                plugin,
                version,
                generic::Check::Request(msg),
            )?
        };
        let mut temp = Temp::new(&dir, id, "bin")?;
        let (tx, rx) = mpsc::sync_channel(1);
        let job = Self {
            request_id: id.into(),
            version: version.into(),
            plugin: plugin.into(),
            action: action.into(),
            before,
            deadline: Instant::now() + Duration::from_secs(48),
            rx,
        };
        let msg = msg.clone();
        std::thread::Builder::new()
            .name("plugin-install".into())
            .spawn(move || {
                let stage = || -> InstallResult<(Temp, Staged)> {
                    let release = if msg["plugin"] == ID {
                        let release = Release::parse(&msg)?;
                        let mut response =
                            GitHubRelease::new(ID, &release.version)?.fetch(Asset::Binary, 42)?;
                        transfer(&mut temp, &release.release, response.body_mut().as_reader())?;
                        Staged::Media(release)
                    } else {
                        Staged::Generic(generic::download(&msg, &mut temp)?)
                    };
                    Ok((temp, release))
                };
                let _ = tx.send(stage());
            })
            .map_err(|_| FAILED)?;
        Ok(job)
    }

    pub(super) fn poll(&self) -> Option<InstallResult<()>> {
        if Instant::now() >= self.deadline {
            return Some(Err("timeout".into()));
        }
        match self.rx.try_recv() {
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => Some(Err(FAILED.into())),
            Ok(result) => Some(result.and_then(|(mut temp, release)| {
                let dir = plugin_dir()?;
                match release {
                    Staged::Media(media) => self.commit(&dir, &mut temp, &media),
                    Staged::Generic(package) => generic::commit(self, &dir, &mut temp, package),
                }
                .map_err(Into::into)
            })),
        }
    }

    fn commit(&self, dir: &File, temp: &mut Temp, release: &Release) -> Result<()> {
        trusted_dir(dir)?;
        let here = dir.metadata().map_err(|_| DENIED)?;
        let original = temp.dir.metadata().map_err(|_| DENIED)?;
        if (here.dev(), here.ino()) != (original.dev(), original.ino())
            || previous(dir, self.before.is_some(), &self.version)? != self.before
        {
            return Err(DENIED);
        }
        let mut metadata = Temp::new(dir, &self.request_id, "receipt")?;
        let data = serde_json::to_vec(release).map_err(|_| INVALID)?;
        metadata.file.write_all(&data).map_err(|_| FAILED)?;
        metadata.publish(&receipt(&release.release.sha256), 0o644, true)?;
        dir.sync_all().map_err(|_| FAILED)?;
        let mode = if self.before.as_ref().is_some_and(|p| p.enabled) {
            0o755
        } else {
            0o644
        };
        temp.publish(MEDIA, mode, self.before.is_some())?;
        if let Some(old) = &self.before {
            if old.hash != release.release.sha256 {
                forget(dir, &old.hash);
            }
        }
        dir.sync_all().map_err(|_| FAILED)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::{Guard, PATH};
    use serde_json::json;
    use std::fs;

    fn request() -> Value {
        let manifest: Value =
            serde_json::from_str(include_str!("../../../../plugins/media/manifest.json")).unwrap();
        json!({"type":"plugin_manage","protocol_version":1,"request_id":"12345678-dada-4000-b000-123456789abc",
               "plugin":ID,"action":"install","version":manifest["version"],
               "release":manifest["artifacts"][format!("linux-{ARCH}")]})
    }

    #[test]
    fn local_approval_and_secure_panel() {
        assert!(secure_panel("wss://site.example:8443/ws/agent"));
        for url in [
            "ws://site.example/ws/agent",
            "wss://site.example/files/ws/agent",
            "wss://u@site.example/ws/agent",
            "wss://site.example?x/ws/agent",
            "wss:///ws/agent",
        ] {
            assert!(!secure_panel(url), "{url}");
        }
        let mut v = request();
        let denial = |v: &Value| {
            super::super::handle(v, &mut Guard::default(), false, false, &mut None).unwrap()["code"]
                .clone()
        };
        assert_eq!(denial(&v), "install_disabled");
        v["url"] = json!("https://other.example/file");
        assert_eq!(denial(&v), "invalid_params");
        assert!(version("0.10.1").unwrap() > version("0.9.2").unwrap());
        for bad in ["1.2.3.4", "1.2.3a", "1.2", "01.0.0", "../bin"] {
            assert!(version(bad).is_err());
        }
    }

    #[test]
    fn pinned_release_paths() {
        let base = "https://github.com/milo-dev-tools/featherprobe/releases/download";
        let media = GitHubRelease::new(ID, "0.1.0").unwrap();
        assert_eq!(
            media.url(Asset::Binary),
            format!("{base}/featherprobe-media-v0.1.0/featherprobe-media-linux-{ARCH}")
        );
        let id = "featherprobe-example-2";
        let v = GitHubRelease::new(id, "1.10.5").unwrap();
        let root = format!("{base}/{id}-v1.10.5");
        assert_eq!(v.url(Asset::Binary), format!("{root}/{id}-linux-{ARCH}"));
        assert_eq!(v.url(Asset::Descriptor), format!("{root}/plugin.json"));
        assert_eq!(v.url(Asset::Signature), format!("{root}/plugin.json.sig"));
        for id in [
            "other",
            "featherprobe-../media",
            "featherprobe-example%2f",
            "featherprobe-x?url",
        ] {
            assert!(GitHubRelease::new(id, "0.1.0").is_err());
        }
        for tag in ["latest", "1.2.3/other", "v1.2.3", "1.2.3?x", "1.2.3#other"] {
            assert!(GitHubRelease::new(ID, tag).is_err());
        }
    }

    #[test]
    fn direct_asset_or_one_https_cdn_hop() {
        let release = GitHubRelease::new(ID, "0.1.0").unwrap();
        let budget = Duration::from_secs(1);
        let direct = release.fetch_with(Asset::Binary, budget, |url, timeout| {
            assert_eq!(url, release.url(Asset::Binary));
            assert_eq!(timeout, budget);
            Ok(Response::new("direct"))
        });
        assert_eq!(direct.unwrap().body(), &"direct");
        for cdn in [
            "https://release-assets.githubusercontent.com/github-production-release-asset/1/a?sig=abc%3D&x=123",
            "https://objects.githubusercontent.com/github-production-release-asset/1/b",
        ] {
            for status in [301,302,303,307,308] {
                let mut calls = 0;
                let response = release.fetch_with(Asset::Binary, budget, |url, remaining| {
                    calls += 1;
                    if calls == 1 {
                        assert_eq!(url, release.url(Asset::Binary));
                        return Ok(Response::builder().status(status).header(LOCATION, cdn).body("discard").unwrap());
                    }
                    assert_eq!(url, cdn);
                    assert!(remaining <= budget && !remaining.is_zero());
                    Ok(Response::new("asset"))
                });
                assert_eq!(response.unwrap().body(), &"asset");
                assert_eq!(calls, 2);
            }
        }
    }

    #[test]
    fn no_other_hosts_credentials_downgrades_chains_or_partial_responses() {
        let release = GitHubRelease::new("featherprobe-load", "0.1.0").unwrap();
        let cdn = "https://release-assets.githubusercontent.com/path";
        let denied = |budget, response, expected_calls| {
            let mut calls = 0;
            let mut first = Some(response);
            let result = release.fetch_with(Asset::Descriptor, budget, |_, _| {
                calls += 1;
                Ok(first.take().unwrap_or_else(|| {
                    Response::builder()
                        .status(302)
                        .header(LOCATION, cdn)
                        .body(())
                        .unwrap()
                }))
            });
            assert_eq!(result.unwrap_err().code(), NETWORK);
            assert_eq!(calls, expected_calls);
        };
        let second = Duration::from_secs(1);
        for url in [
            "http://release-assets.githubusercontent.com/path",
            "//release-assets.githubusercontent.com/path",
            "/asset",
            "https://user@objects.githubusercontent.com/asset",
            "https://objects.githubusercontent.com@other.invalid/asset",
            "https://objects.githubusercontent.com:443/path",
            "https://objects.githubusercontent.com/asset#fragment",
            "https://objects.githubusercontent.com.other.invalid/path",
            "https://github.com/milo-dev-tools/featherprobe/releases/latest",
            "https://panel.example/plugins/load",
            "https://127.0.0.1/asset",
        ] {
            denied(
                second,
                Response::builder()
                    .status(302)
                    .header(LOCATION, url)
                    .body(())
                    .unwrap(),
                1,
            );
        }
        denied(
            second,
            Response::builder()
                .status(302)
                .header(LOCATION, cdn)
                .header(LOCATION, cdn)
                .body(())
                .unwrap(),
            1,
        );
        for status in [206, 302, 404, 503] {
            denied(
                second,
                Response::builder().status(status).body(()).unwrap(),
                1,
            );
        }
        let redirect = || {
            Response::builder()
                .status(302)
                .header(LOCATION, cdn)
                .body(())
                .unwrap()
        };
        denied(second, redirect(), 2);
        denied(Duration::ZERO, redirect(), 1);
    }

    #[test]
    fn download_faults_identify_the_failed_hop_without_echoing_secrets() {
        use std::io::{Error as IoError, ErrorKind};
        use ureq::Error;
        let release = GitHubRelease::new(ID, "0.1.0").unwrap();
        for cdn in [false, true] {
            let site = if cdn { "cdn" } else { "github" };
            for (cause, kind) in [
                (Error::HostNotFound, "dns"),
                (Error::Tls("private error"), "tls"),
                (
                    Error::Io(IoError::new(
                        ErrorKind::InvalidData,
                        rustls::Error::General("private".into()),
                    )),
                    "tls",
                ),
                (Error::Timeout(ureq::Timeout::Global), "timeout"),
                (Error::Io(ErrorKind::TimedOut.into()), "timeout"),
                (Error::Io(ErrorKind::NetworkUnreachable.into()), "connect"),
                (Error::ConnectionFailed, "connect"),
                (Error::StatusCode(401), "forbidden"),
                (Error::StatusCode(403), "forbidden"),
                (Error::StatusCode(404), "missing"),
                (Error::StatusCode(410), "missing"),
                (Error::StatusCode(429), "limited"),
                (Error::StatusCode(502), "http"),
            ] {
                let mut cause = Some(cause);
                let mut attempts = 0;
                let error = release
                    .fetch_with(Asset::Binary, Duration::from_secs(5), |_, _| {
                        attempts += 1;
                        if cdn && attempts == 1 {
                            return Ok(Response::builder()
                                .status(302)
                                .header(
                                    LOCATION,
                                    "https://objects.githubusercontent.com/artifact?sig=private",
                                )
                                .body(())
                                .unwrap());
                        }
                        Err(cause.take().unwrap())
                    })
                    .unwrap_err();
                assert_eq!(attempts, if cdn { 2 } else { 1 });
                let msg = super::super::response("id", ID, "update", "0.1.0", Err(error));
                assert_eq!(msg["ok"], false);
                assert_eq!(msg["code"], NETWORK);
                assert_eq!(msg["diagnostic"], format!("{site}_{kind}"));
                assert!(!msg.to_string().contains("private"));
            }
        }
        let unknown = Origin::GitHub.transport(Error::Io(IoError::other("private")));
        assert_eq!(unknown.code(), NETWORK);
        assert_eq!(unknown.diagnostic(), None);
        let response =
            super::super::response("id", ID, "enable", "0.1.0", Err(Origin::GitHub.status(503)));
        assert!(response.get("diagnostic").is_none());
    }

    #[test]
    fn repository_redirect_and_second_redirect_are_blocked_without_fallback() {
        let release = GitHubRelease::new(ID, "0.1.0").unwrap();
        let cdn = "https://release-assets.githubusercontent.com/asset?sig=private";
        for (location, calls) in [(release.url(Asset::Binary), 1), (cdn.to_owned(), 2)] {
            let mut requests = 0;
            let result = release.fetch_with(Asset::Binary, Duration::from_secs(5), |_, _| {
                requests += 1;
                Ok(Response::builder()
                    .status(301)
                    .header(LOCATION, &location)
                    .body(())
                    .unwrap())
            });
            assert_eq!(requests, calls);
            assert_eq!(
                result.unwrap_err(),
                InstallError::Download("redirect_blocked")
            );
        }
    }

    #[test]
    fn signature_binds_release() {
        let v = request();
        assert!(Release::parse(&v).is_ok());
        for field in ["bytes", "sha256", "signature", "url"] {
            let mut wrong = v.clone();
            wrong["release"][field] = match field {
                "bytes" => json!(1024),
                "sha256" => json!("f".repeat(64)),
                "signature" => json!("0".repeat(128)),
                _ => json!("ignored"),
            };
            assert!(Release::parse(&wrong).is_err());
        }
        let mut wrong = v;
        wrong["version"] = json!("99.0.1");
        assert!(Release::parse(&wrong).is_err());
    }

    #[test]
    #[ignore = "requires root and a Media fixture matching the release manifest"]
    fn install_on_scratch_volume() {
        let path = std::env::temp_dir().join(format!("media-install-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        let dir = File::open(&path).unwrap();
        super::super::SCRATCH.with(|s| *s.borrow_mut() = Some(dir.try_clone().unwrap()));
        let release = Release::parse(&request()).unwrap();
        let id = "signed-fixture";
        let file = path.join(ID);
        let job = Download {
            request_id: id.to_owned(),
            plugin: ID.into(),
            action: "install".into(),
            version: release.version.clone(),
            before: None,
            deadline: Instant::now() + Duration::from_secs(60),
            rx: mpsc::channel().1,
        };
        for bytes in [
            b"bad".to_vec(),
            vec![0; release.release.bytes as usize],
            vec![1; release.release.bytes as usize + 1],
        ] {
            let mut temp = Temp::new(&dir, id, "bin").unwrap();
            assert_eq!(
                transfer(&mut temp, &release.release, &bytes[..]).map_err(InstallError::code),
                Err(INVALID)
            );
        }
        assert_eq!(fs::read_dir(&path).unwrap().count(), 0);
        let mut temp = Temp::new(&dir, id, "bin").unwrap();
        transfer(&mut temp, &release.release, File::open(PATH).unwrap()).unwrap();
        fs::write(&file, b"concurrent local install").unwrap();
        assert_eq!(
            job.commit(&dir, &mut temp, &release),
            Err("already_installed")
        );
        assert_eq!(fs::read(&file).unwrap(), b"concurrent local install");
        fs::remove_file(&file).unwrap();
        job.commit(&dir, &mut temp, &release).unwrap();
        assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o644);
        assert_eq!(fs::read(&file).unwrap(), fs::read(PATH).unwrap());
        drop(temp);
        assert!(matches!(
            previous(&dir, true, &release.version),
            Err("already_current")
        ));
        assert!(matches!(
            previous(&dir, true, "0.0.1"),
            Err("unsupported_version")
        ));
        super::super::apply(&dir, "enable", &release.version, true).unwrap();
        let (minor, patch) = release.version.rsplit_once('.').unwrap();
        let next = format!("{minor}.{}", patch.parse::<u32>().unwrap() + 1);
        let before = previous(&dir, true, &next).unwrap();
        assert!(before.unwrap().enabled);
        super::super::apply(&dir, "uninstall", &release.version, true).unwrap();
        assert_eq!(fs::read_dir(&path).unwrap().count(), 0);
        super::super::SCRATCH.with(|s| *s.borrow_mut() = None);
        fs::remove_dir(path).unwrap();
    }
}
