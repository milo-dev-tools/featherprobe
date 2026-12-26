// From a reviewed checkout: node scripts/sign-agent-release.mjs RELEASE_ASSET_DIR
// Set FEATHERPROBE_AGENT_SIGNING_KEY to a private Ed25519 PKCS#8 PEM outside
// the repository, or use ~/.config/featherprobe/agent-release.pem.
import {createHash, createPrivateKey, createPublicKey, randomUUID, sign} from "node:crypto";
import {closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync,
  realpathSync, unlinkSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {dirname, join, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {AGENT_PUBLIC_KEY, agentManifestMessage, verifyAgentManifest} from "../server/src/agent-manifest.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function check(valid, reason) {
  if (!valid) throw Error(reason);
}

function readFile(path, limit, secret = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size > 0 && stat.size <= limit, "Invalid file type or size");
    if (secret) {
      check(stat.uid === process.getuid() && stat.nlink === 1 && !(stat.mode & 0o077),
        "The key must be owned by you, with no other links or group/other permissions");
    }
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function signingKey(assets) {
  const path = resolve(process.env.FEATHERPROBE_AGENT_SIGNING_KEY ||
    join(homedir(), ".config/featherprobe/agent-release.pem"));
  const folder = realpathSync(dirname(path)) + sep;
  check(!folder.startsWith(realpathSync(root) + sep) && !folder.startsWith(assets + sep),
    "Keep the signing key outside the repository and the release directory");
  const pem = readFile(path, 8192, true);
  check(pem.toString("ascii").startsWith("-----BEGIN PRIVATE KEY-----"), "Expected a PKCS#8 PEM");
  const key = createPrivateKey(pem);
  const pub = createPublicKey(key).export({format:"jwk"});
  check(key.asymmetricKeyType === "ed25519" && Buffer.from(pub.x,"base64url").toString("hex") === AGENT_PUBLIC_KEY,
    "The signing key does not match the panel's Agent verification key");
  return key;
}

function releaseFields(assets) {
  const lock = JSON.parse(readFile(join(root,"server/src/release-lock.json"), 1024 * 1024));
  const {version, installer_sha256} = lock.agent;
  const cargo = readFile(join(root,"agent/Cargo.toml"), 65536).toString();
  check(lock.repository === "milo-dev-tools/featherprobe" &&
    /^\[package\]\s+name = "featherprobe-agent"\s+version = "([^"]+)"/.exec(cargo)?.[1] === version,
    "Agent version or repository mismatch");
  const installer = readFile(join(assets,"install.sh"), 262144);
  check(sha(installer) === installer_sha256 && ["install.sh","server/public/install.sh"].every(name =>
    installer.equals(readFile(join(root,name), 262144))), "Installer mismatch");
  const lines = installer.toString().split("\n");
  function pin(name, value) {
    const matches = lines.filter(line => line.startsWith(name + "="));
    check(matches.length === 1 && matches[0] === name + "=" + value, "Incorrect installer pin " + name);
  }
  pin("AGENT_VERSION", version);
  function asset(name) {
    const expected = lock.files["/agent/" + name];
    const data = readFile(join(assets,name), 4 * 1024 * 1024);
    check(expected?.name === name && expected.tag === "featherprobe-agent-v" + version &&
      expected.bytes === data.length && expected.sha256 === sha(data), "Release lock mismatch for " + name);
    return data;
  }
  const fields = {schema:1, repository:lock.repository, version, installer_sha256};
  for (const arch of ["x86_64","aarch64"]) {
    const name = "featherprobe-agent-" + arch;
    const digest = sha(asset(name));
    check(asset(name + ".sha256").toString() === digest + "  " + name + "\n", "Checksum mismatch for " + name);
    pin("SHA256_" + arch.toUpperCase(), digest);
    fields[arch + "_sha256"] = digest;
  }
  return fields;
}

function publishFile(assets, data) {
  const output = join(assets,"agent-release.json");
  const tmp = join(assets,".agent-release-" + randomUUID());
  // Link the fully written file without ever replacing an existing manifest.
  writeFileSync(tmp, data, {flag:"wx"});
  try {
    linkSync(tmp, output);
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    check(readFile(output, 8192).equals(data), "Refusing to replace a different agent-release.json");
  } finally { unlinkSync(tmp); }
  console.log("Verified " + output);
}

async function main() {
  check(process.argv.length === 3 && process.argv[2], "Usage: node scripts/sign-agent-release.mjs RELEASE_ASSET_DIR");
  check(lstatSync(process.argv[2]).isDirectory(), "Expected a release directory, not a symlink");
  const assets = realpathSync(process.argv[2]);
  const fields = releaseFields(assets);
  const signature = sign(null, agentManifestMessage(fields), signingKey(assets)).toString("hex");
  const manifest = {...fields, signature};
  await verifyAgentManifest(manifest);
  publishFile(assets, Buffer.from(JSON.stringify(manifest) + "\n"));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
