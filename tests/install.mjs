// Unprivileged installer integration test. All paths point inside one temp
// directory. No host service, network, credentials or root account required.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";

const read = path => readFileSync(path, "utf8");
const source = read(new URL("../install.sh", import.meta.url));
assert.equal(source, read(new URL("../server/public/install.sh", import.meta.url)));
const root = mkdtempSync("/tmp/np-install-");
const mock = root + "/mock", script = root + "/install", log = root + "/log";
const env = root + "/etc/nodepulse/agent.env", unit = root + "/etc/systemd/system/nodepulse-agent.service";
const bin = root + "/usr/local/bin/nodepulse-agent", dir = root + "/usr/local/libexec/nodepulse";
const alias = root + "/usr/local/bin/featherprobe-agent";
const token = "fake_token_for_test", server = "wss://panel.example:8443/";
const allow = "--allow-plugin-install", deny = "--disable-plugin-install";
const flags = ["--server",server,"--id","demo","--token",token,"--interval","2"];
const version = source.match(/^AGENT_VERSION=(\d+\.\d+\.\d+)$/m)[1];
const repo = "https://github.com/milo-dev-tools/featherprobe/releases/download/nodepulse-agent-v" + version;
const origin = repo + "/nodepulse-agent-x86_64";
const asset = "https://release-assets.githubusercontent.com/release/123?sp=r&sig=some%2Bvalue";
const sha = body => createHash("sha256").update(body).digest("hex");
const write = (path, data) => writeFileSync(path, data, {mode:0o600});
const shim = (name, body) => writeFileSync(mock + "/" + name, "#!/bin/sh\nset -eu\n" + body + "\n", { mode:0o755 });
const check = (args, vars = {}, success = true) => {
  write(log, "");
  const res = spawnSync(process.env.TEST_SHELL || "/bin/sh", [script,...args], {
    cwd:root, encoding:"utf8", timeout:15000,
    env:{PATH:mock + ":/bin:/usr/bin:/sbin", TEST_ROOT: root, ...vars},
  });
  const output = res.stdout + res.stderr;
  assert(!output.includes(token) && !read(log).includes(token), "installer leaked token");
  assert(!output.includes("some%2Bvalue") && !read(log).includes("panel.example"));
  assert(!existsSync(root+"/unverified"), "installer executed an unverified binary");
  assert.ifError(res.error);
  assert.equal(res.status === 0, success, output);
};
const reject = (args, vars) => check(args, vars, false);
const release = id => {
  // Mock a new version and its independent pins, without requiring build outputs.
  const binary = arch => '#!/bin/sh\n# ' + id + " " + arch + '\n[ "$1" = --help ]\n';
  const x64 = binary("x86_64"), arm64 = binary("aarch64");
  write(root + "/release", x64);
  write(root + "/arm64", arm64);
  write(script, source.replaceAll("/usr", root + "/usr").replaceAll("/etc", root + "/etc")
    .replace(/^SHA256_X86_64=[0-9a-f]{64}$/m,"SHA256_X86_64="+sha(x64))
    .replace(/^SHA256_AARCH64=[0-9a-f]{64}$/m,"SHA256_AARCH64="+sha(arm64)));
  return x64;
};
try {
  assert.notEqual(process.getuid(), 0, "run this test without privileges");
  mkdirSync(mock);
  shim("id", "echo 0");
  shim("sleep", ":");
  shim("uname", 'echo "\${TEST_ARCH:-x86_64}"');
  shim("stat", `
    mode=$(command -p stat -c "%a" "$3" 2>/dev/null || command -p stat -f "%Lp" "$3")
    if [ "$3" = "\${UNTRUSTED:-}" ]; then echo "501:$mode"; else echo "0:$mode"; fi`);
  shim("systemctl", `
    echo "$*" >> "$TEST_ROOT/log"
    case "$1" in
      show) echo "User=\${USER_OVERRIDE:-root}"; echo "DynamicUser=\${DYNAMIC:-no}" ;;
      restart) if [ -f "$TEST_ROOT/fail-once" ]; then rm "$TEST_ROOT/fail-once"; exit 1; fi ;;
      is-active) [ -z "\${INACTIVE:-}" ] ;;
    esac`);
  const client = `
    echo "$*" >> "$TEST_ROOT/log"
    [ -z "\${NODEPULSE_TOKEN:-}\${NODEPULSE_SERVER:-}\${NODEPULSE_ID:-}\${NODEPULSE_SERVER_ID:-}\${TOKEN:-}\${SERVER:-}\${SERVER_ID:-}" ] || exit 1
    [ -z "\${FEATHERPROBE_TOKEN:-}\${FEATHERPROBE_SERVER:-}\${FEATHERPROBE_ID:-}\${FEATHERPROBE_SERVER_ID:-}" ] || exit 1
    case "$0" in
      */curl) [ "$1" = -q ]; client=curl ;;
      */wget) client=wget ;;
    esac
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --dump-header) shift; headers="$1" ;;
        -o|-O) shift; out="$1" ;;
        -L|--location|--location-trusted|--insecure|-k) exit 2 ;;
        http*) url="$1" ;;
      esac
      shift
    done
    case "$url" in
      https://github.com/*) code="\${HTTP_STATUS:-200}" ;;
      *) code="\${FINAL_STATUS:-200}" ;;
    esac
    if [ "$client" = curl ]; then
      printf 'HTTP/1.1 200 Connection established\\r\\n\\r\\nHTTP/2 %s\\r\\n' "$code" > "$headers"
      [ -z "\${LOCATION:-}" ] || printf 'location: %s\\r\\n' "$LOCATION" >> "$headers"
    else
      printf '  HTTP/1.1 %s Test\\n' "$code" >&2
      [ -z "\${LOCATION:-}" ] || printf '  Location: %s\\nLocation: %s [following]\\n' "$LOCATION" "$LOCATION" >&2
      [ "$code" = 200 ] || exit 8
    fi
    case "$url" in
      *-aarch64) cp "$TEST_ROOT/arm64" "$out" ;;
      *) cp "$TEST_ROOT/release" "$out" ;;
    esac
    [ -z "\${DOWNLOAD_FAILURE:-}" ]`;
  shim("curl",client);
  shim("wget",client);

  const v1 = release("1");
  const malicious = '#!/bin/sh\ntouch "$TEST_ROOT/unverified"\n';
  write(root + "/tampered",malicious);
  reject(flags,{NODEPULSE_BINARY:root+"/tampered", NODEPULSE_SHA256:sha(malicious)});
  reject(flags,{NODEPULSE_DOWNLOAD_URL:"https://other.example/file"});
  reject(flags,{NODEPULSE_SHA256:"invalid"});
  reject(flags,{FEATHERPROBE_BINARY:root+"/tampered", FEATHERPROBE_SHA256:sha(malicious)});
  reject(flags,{FEATHERPROBE_DOWNLOAD_URL:"https://other.example/file"});
  reject(flags,{FEATHERPROBE_SHA256:"invalid"});
  reject(flags,{TEST_ARCH:"riscv64"});
  assert(!existsSync(bin));
  assert(!existsSync(alias));
  check([], {FEATHERPROBE_SERVER:server, FEATHERPROBE_SERVER_ID:"demo", FEATHERPROBE_TOKEN:token,
    FEATHERPROBE_INTERVAL:"2", FEATHERPROBE_USER:"nobody", FEATHERPROBE_PLUGIN_INSTALL:"1",
    NODEPULSE_SERVER:"invalid", NODEPULSE_ID:"legacy-id", NODEPULSE_TOKEN:"legacy-token", NODEPULSE_INTERVAL:"5"});
  assert.equal(readlinkSync(alias),"nodepulse-agent");
  assert.equal(read(alias),v1);
  assert.equal(read(env),[
    "NODEPULSE_SERVER="+server,"NODEPULSE_ID=demo","NODEPULSE_TOKEN="+token,
    "NODEPULSE_INTERVAL=2","NODEPULSE_PLUGIN_INSTALL=0",""
  ].join("\n"));
  assert.match(read(unit), /User=nobody/);
  unlinkSync(alias);
  write(alias, "custom alias");
  check([], {FEATHERPROBE_SERVER:server, FEATHERPROBE_ID:"new-id", FEATHERPROBE_SERVER_ID:"ignored",
    FEATHERPROBE_TOKEN:token, FEATHERPROBE_BINARY:root+"/release", FEATHERPROBE_SHA256:sha(v1)});
  assert.match(read(env), /^NODEPULSE_ID=new-id$/m);
  assert.equal(read(alias),"custom alias");
  unlinkSync(alias);
  const renamed = read(env).replaceAll("NODEPULSE_", "FEATHERPROBE_");
  write(env,renamed);
  check(["--upgrade"]);
  assert.equal(readlinkSync(alias),"nodepulse-agent");
  assert.equal(read(env),renamed);
  check(["--upgrade",allow]);
  assert.equal(read(env),renamed.replace("PLUGIN_INSTALL=0","PLUGIN_INSTALL=1"));
  write(env,renamed+"NODEPULSE_PLUGIN_INSTALL=1\n");
  reject(["--upgrade"]);
  check(["--upgrade",deny]);
  assert.equal(read(env),renamed);
  write(env,renamed+"NODEPULSE_SERVER="+server+"\n");
  reject(["--upgrade"]);
  console.log("PASS FeatherProbe names, precedence, service compatibility and non-destructive alias");
  check([], {NODEPULSE_SERVER:server, NODEPULSE_ID:"demo", NODEPULSE_TOKEN:token, TEST_ARCH:"arm64"});
  assert(read(log).includes(repo+"/nodepulse-agent-aarch64"));
  assert.equal(read(bin),read(root+"/arm64"));
  reject(flags, {NODEPULSE_BINARY:root+"/arm64", TEST_ARCH:"amd64"});
  check([], {NODEPULSE_SERVER:"http://localhost:8787", NODEPULSE_SERVER_ID:"demo",
    NODEPULSE_TOKEN:token, NODEPULSE_BINARY:root+"/release", NODEPULSE_USER:"nobody"});
  assert.equal(read(bin),v1);
  assert.match(read(env), /NODEPULSE_PLUGIN_INSTALL=0/);
  assert.match(read(unit), /User=nobody/);
  reject(["--upgrade"]);
  reject([...flags,allow], {NODEPULSE_USER:"nobody"});
  reject([...flags,allow,deny]);
  reject([...flags,"--server","http://panel.example",allow]);
  check([...flags, allow]);
  assert.match(read(env), /NODEPULSE_PLUGIN_INSTALL=1/);
  assert.equal(statSync(env).mode & 0o777,0o600);
  assert.equal(statSync(dir).mode & 0o777,0o755);
  assert(!existsSync(dir+"/.media-managed"));
  console.log("PASS legacy offline install, permission defaults, HTTPS and root-only opt-in");

  // Simulate a customized pre-plugin configuration, including literal shell syntax.
  const original = read(env).replace(/NODEPULSE_PLUGIN_INSTALL=1\n/,"")
    .replace(server, "'" + server + "'") + 'EXTRA=$(touch injected)\n# preserve me\n';
  const service = read(unit) + "# custom unit\n";
  write(env, original);
  write(unit, service);
  const v2 = release("2");
  check(["--upgrade"], { NODEPULSE_SERVER:"https://other.example" });
  assert.equal(read(bin),v2);
  assert.equal(read(env),original);
  assert.equal(read(unit),service);
  assert(!existsSync(root + "/injected"));
  assert(read(log).includes(origin) && !read(log).includes(".sha256"));
  assert.match(read(log), /--proto =https .*--max-time/);
  assert(!read(log).includes("other.example"));
  assert(!read(log).includes("enable ") && read(log).includes("restart nodepulse-agent"));
  const upgrade = ["--upgrade",allow];
  reject(upgrade, { USER_OVERRIDE:"nobody" });
  reject(upgrade, { DYNAMIC:"yes" });
  reject(upgrade, { NODEPULSE_DOWNLOAD_URL:"https://other.example" });
  reject(upgrade, { NODEPULSE_BINARY:root+"/release" });
  reject(upgrade, { FEATHERPROBE_BINARY:root+"/release" });
  reject(upgrade, { HTTP_STATUS:"302" });
  reject(upgrade, { DOWNLOAD_FAILURE:"1" });
  reject(upgrade, { HTTP_STATUS:"206" });
  for (const location of ["http://release-assets.githubusercontent.com/x",
    "https://release-assets.githubusercontent.com.evil.example/x",
    "https://release-assets.githubusercontent.com@other.example/x",
    "https://release-assets.githubusercontent.com:443/x",
    asset+"#fragment",asset+"\r\nLocation: "+asset, "/relative"]) {
    reject(upgrade,{HTTP_STATUS:"302",LOCATION:location});
    assert.equal(read(log).match(/--dump-header/g).length,1);
  }
  reject(upgrade,{HTTP_STATUS:"302",FINAL_STATUS:"302",LOCATION:asset});
  check(upgrade,{HTTP_STATUS:"302",LOCATION:asset});
  assert(read(log).includes(origin) && read(log).includes(asset));
  check(upgrade,{HTTP_STATUS:"307",LOCATION:"https://objects.githubusercontent.com/github/signed"});
  assert(read(log).includes("objects.githubusercontent.com"));
  assert.equal(read(bin),v2);
  assert.equal(read(alias),v2);
  reject(upgrade, { UNTRUSTED:dir });
  chmodSync(dir,0o775);
  reject(upgrade);
  chmodSync(dir,0o755);
  rmSync(dir, {recursive:true});
  symlinkSync(mock,dir);
  reject(upgrade);
  unlinkSync(dir);
  check(upgrade);
  const granted = original + "NODEPULSE_PLUGIN_INSTALL=1\n";
  assert.equal(read(env),granted);
  check(["--upgrade"]);
  assert.equal(read(env),granted);
  check(["--upgrade",deny]);
  const revoked = original + "NODEPULSE_PLUGIN_INSTALL=0\n";
  assert.equal(read(env),revoked);
  console.log("PASS pinned GitHub upgrade, redirect restrictions, preserve/replace/revoke, symlink, mode and owner checks");

  release("3");
  write(root+"/release",malicious);
  reject(upgrade,{NODEPULSE_SHA256:sha(malicious),SHA256_X86_64:sha(malicious)});
  release("3");
  write(root+"/release",v1);
  reject(upgrade);
  assert.equal(read(bin),v2);
  release("3");
  write(root+"/fail-once","yes");
  reject(upgrade);
  assert.equal(read(log).match(/restart nodepulse-agent/g).length,2);
  reject(upgrade,{ INACTIVE:"yes" });
  assert.equal(read(env),revoked);
  assert.equal(read(unit),service);
  assert.equal(read(bin),v2);
  assert(!existsSync(root + "/injected"));
  console.log("PASS checksum failures, restart and health-check rollback");

  // Remove curl from this isolated PATH to exercise the GNU Wget branch.
  unlinkSync(mock+"/curl");
  for (const tool of ["awk","cat","chmod","cp","grep","mkdir","mktemp","mv","rm","tr","sha256sum","shasum","openssl"]) {
    const path = ["/bin","/usr/bin"].map(d=>d+"/"+tool).find(p=>existsSync(p));
    if (path) symlinkSync(path,mock+"/"+tool);
  }
  check(["--upgrade"], {PATH:mock,HTTP_STATUS:"302",LOCATION:asset});
  assert(read(log).includes("--no-config --no-netrc") && read(log).includes("--max-redirect=0"));
  assert(read(log).includes(origin) && read(log).includes(asset));
  reject(["--upgrade"], {PATH:mock,HTTP_STATUS:"302",LOCATION:"https://other.example/binary"});
  reject(["--upgrade"], {PATH:mock,DOWNLOAD_FAILURE:"1"});
  console.log("PASS GNU Wget origin, redirect restrictions and download failure");
} finally {
  rmSync(root, {recursive:true, force:true});
}
