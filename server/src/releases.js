import lock from "./release-lock.json" with { type:"json" };
import { LEGACY_REPO, REPO } from "./plugin-release.js";

const { version, installer_sha256: digest } = lock.agent;
if (![REPO,LEGACY_REPO].includes(lock.repository) || !/^\d+\.\d+\.\d+$/.test(version) ||
    !/^[a-f0-9]{64}$/.test(digest)) throw Error("Invalid Agent release");
const tag = "nodepulse-agent-v" + version;
const root = "https://github.com/" + REPO + "/releases/";

// Do not pipe an unchecked response into a privileged shell. The node's
// enrollment arguments go only to the verified local installer.
function command(args) {
  return [
    "(set -eu", 'f=$(mktemp)', `trap 'rm -f "$f"' EXIT`,
    `curl -q -fsSL --proto '=https' --proto-redir '=https' --max-redirs 1 --max-time 90 '${root}download/${tag}/install.sh' -o "$f"`,
    `printf '%s  %s\\n' '${digest}' "$f" | sha256sum -c -`,
    `sudo bash "$f" ${args})`,
  ].join("; ");
}

export function installCommand(origin, id, token, seconds, allow) {
  const url = new URL(origin);
  if (url.origin !== origin || !["http:","https:"].includes(url.protocol) || origin.includes("'") ||
      !/^srv_[a-z0-9]+$/.test(id) || !/^np_[a-zA-Z0-9_-]+$/.test(token) || ![2,5].includes(seconds))
    throw Error("Invalid installer parameters");
  return command(`--server '${origin}' --id ${id} --token ${token} --interval ${seconds}${allow?" --allow-plugin-install":""}`);
}

export const agentRelease = {
  version, page:root+"tag/"+tag,
  upgrade:command("--upgrade"),
  authorize:command("--upgrade --allow-plugin-install"),
};
