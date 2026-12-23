"""Restore omitted release fixtures against the panel's pinned SHA-256 digests."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]
PLUGINS = ROOT / "plugins"
PUBLIC = ROOT / "server/public"
COLLECTOR_DIST = ROOT / "collectors/ssh-summary/target/dist"
LOCK = ROOT / "server/src/release-lock.json"
REPO = "milo-dev-tools/featherprobe"
REPO_URL = f"https://github.com/{REPO}"
ARCHES = ("x86_64", "aarch64")
def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def collector_assets(version):
    # The 0.8.x release bundles and their compatibility URLs are immutable.
    if tuple(map(int, version.split("."))) < (0, 9, 0):
        return {}
    return {"featherprobe-ssh-summary-" + arch:arch for arch in ARCHES}


def fetch_public(tag, name, size):
    require(re.fullmatch(r"nodepulse-[a-z][a-z0-9-]*-v[0-9]+\.[0-9]+\.[0-9]+", tag), "invalid tag")
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]+", name), "invalid asset")
    require(0 < size <= 4194304, "invalid asset size")
    url = f"{REPO_URL}/releases/download/{tag}/{name}"
    # A newly published draft can briefly return 404 at its public URL.
    # Each attempt starts with an empty buffer. Never retry a digest mismatch.
    for delay in (0, 3, 8, 15):
        if delay:
            time.sleep(delay)
        result = subprocess.run(["curl", "-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https",
                                 "--max-redirs", "1", "--max-time", "65",
                                 "--max-filesize", str(size), url], stdout=subprocess.PIPE)
        if result.returncode not in (6, 7, 16, 18, 22, 28, 52, 55, 56, 92):
            break
    result.check_returncode()
    require(len(result.stdout) == size, f"wrong size: {tag}/{name}")
    return result.stdout


def public_check(tag, assets):
    for name, data in assets.items():
        require(fetch_public(tag, name, len(data)) == data, f"public bytes differ: {tag}/{name}")
    print(f"verified {tag} ({len(assets)} assets)", flush=True)


def restore():
    """Populate ignored test fixtures from the reviewed lock. Never replace local builds."""
    lock = json.loads(LOCK.read_bytes())
    require(lock["repository"] == REPO, "unexpected repository")
    def restore_asset(item, targets):
        name = item["name"]
        data = None
        for target in targets:
            require(target.resolve() == target, f"refusing symlink: {target}")
            if target.exists():
                require(target.is_file() and target.stat().st_size == item["bytes"],
                        f"unexpected file, refusing to overwrite: {target}")
                data = target.read_bytes()
                require(sha(data) == item["sha256"], f"local file differs, refusing to overwrite: {target}")
        if data is None:
            data = fetch_public(item["tag"], name, item["bytes"])
            require(sha(data) == item["sha256"], f"unexpected digest: {name}")
        for target in targets:
            if target.exists():
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as dest:
                dest.write(data)
            if not name.endswith(".sha256"):
                target.chmod(0o755)
        print("checked", name, flush=True)

    version = lock["agent"]["version"]
    collectors = lock.get("collectors", {})
    expected = {name + suffix for name in collector_assets(version) for suffix in ("", ".sha256")}
    require(set(collectors) == expected, "unexpected collector assets")
    for name, item in collectors.items():
        require(item["name"] == name and item["tag"] == "nodepulse-agent-v" + version, "invalid collector pin")
        restore_asset(item, [COLLECTOR_DIST / name])

    current = {p["manifest"]["id"]:p["manifest"]["version"]
               for p in json.loads((ROOT / "server/src/generic-catalog.json").read_bytes())}
    for path, item in lock["files"].items():
        name = item["name"]
        if name in ("plugin.json", "plugin.json.sig"):
            continue  # Versioned descriptions are already in source control.
        require(path.rsplit("/", 1)[-1] == name, "invalid compatibility path")
        if re.fullmatch(r"/agent/nodepulse-agent-(x86_64|aarch64)(\.sha256)?", path):
            targets = [PUBLIC / path[1:]]
            if name == "nodepulse-agent-x86_64":
                targets.append(ROOT / "agent/nodepulse-agent")
        else:
            match = re.fullmatch(r"/plugins/([a-z][a-z0-9-]*)/(?:(\d+\.\d+\.\d+)/)?nodepulse-\1-linux-(x86_64|aarch64)", path)
            require(match, "invalid plugin path")
            targets = [PUBLIC / path[1:]]
            if not match[2] or current.get("nodepulse-" + match[1]) == match[2]:
                targets.append(PLUGINS / match[1] / "dist" / name)
        restore_asset(item, targets)


if __name__ == "__main__":
    try:
        restore()
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error))
