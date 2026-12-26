import lock from "./release-lock.json" with { type:"json" };
import { REPO } from "./plugin-release.js";

const { version, installer_sha256: digest } = lock.agent;
if (lock.repository !== REPO || !/^\d+\.\d+\.\d+$/.test(version) ||
    !/^[a-f0-9]{64}$/.test(digest)) throw Error("Invalid Agent release");
const tag = "featherprobe-agent-v" + version;
const root = "https://github.com/" + REPO + "/releases/";

// Only the known old alias needs the transition wrapper on first install.
// Both files are pinned independently. Never send enrollment values to curl.
const migrationDigest = "0e0474a41c9c115ba1c570f865582ca9b50a0e76472bc294f95286ac17b68b5a";
function command(args, panel = null, mode = "enroll") {
  const steps = [
    "(set -eu", 'f=$(mktemp)', 'm=', `trap 'rm -f "$f" "$m"' EXIT`,
    `curl -q -fsSL --proto '=https' --proto-redir '=https' --max-redirs 1 --max-time 90 '${root}download/${tag}/install.sh' -o "$f"`,
    `printf '%s  %s\\n' '${digest}' "$f" | sha256sum -c -`,
  ];
  if (!panel) return [...steps, `sudo bash "$f" ${args})`].join("; ");
  const helper = [
    'm=$(mktemp)',
    `curl -q -fsS --proto '=https' --max-time 30 "$p/migrate-agent.sh" -o "$m"`,
    `printf '%s  %s\\n' '${migrationDigest}' "$m" | sha256sum -c -`,
  ].join("; ");
  steps.push(`p='${panel}'`);
  if (mode === "migrate") {
    steps.push(helper, 'sudo bash "$m" "$f" migrate "$p" __NODE__)');
  } else if (mode === "reissue") {
    // Avoid recording the replacement credential in sudo's argument log.
    steps.push(helper, `printf '%s\\n' '${args.token}' | sudo bash "$m" "$f" reissue "$p" ${args.id} ${args.seconds} ${args.allow ? 1 : 0})`);
  } else {
    steps.push(`set -- ${args}`, `if [ -L /usr/local/bin/featherprobe-agent ]; then ${helper}; sudo bash "$m" "$f" enroll "$@"; else sudo bash "$f" "$@"; fi)`);
  }
  return steps.join("; ");
}

export function installCommand(origin, id, token, seconds, allow, reissue = false) {
  const url = new URL(origin);
  if (url.origin !== origin || !["http:","https:"].includes(url.protocol) || origin.includes("'") ||
      !/^srv_[a-z0-9]+$/.test(id) || !/^fp_[a-zA-Z0-9_-]+$/.test(token) || ![2,5].includes(seconds))
    throw Error("Invalid installer parameters");
  if (reissue && url.protocol === "https:") return command({id,token,seconds,allow},origin,"reissue");
  return command(`--server '${origin}' --id ${id} --token ${token} --interval ${seconds}${allow?" --allow-plugin-install":""}`, url.protocol === "https:" ? origin : null);
}

export const agentRelease = {
  version, page:root+"tag/"+tag,
  migrate:command("", "__PANEL__", "migrate"),
  upgrade:command("--upgrade"),
  authorize:command("--upgrade --allow-plugin-install"),
};

// Only a short-lived handoff secret enters the copied SSH command. The
// installation token and the panel login never leave their existing stores.
export const uninstallDigest = "85fca4760b339ddac97a191398e98b8bb23c709f21d9c5de57276ea897ae9dc4";
export function uninstallCommand(origin,id,job,token) {
  if (!/^https:\/\/[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?$/.test(origin) || new URL(origin).origin !== origin ||
      !/^srv_[a-z0-9]{1,32}$/.test(id) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(job) ||
      !/^[0-9a-f]{64}$/.test(token)) throw Error("Invalid uninstall parameters");
  return [
    "(set -eu", "umask 077", "f=$(mktemp)", `trap 'rm -f "$f"' EXIT`,
    `curl -q -fsS --proto '=https' --max-time 30 '${origin}/uninstall-agent.sh' -o "$f"`,
    `printf '%s  %s\\n' '${uninstallDigest}' "$f" | sha256sum -c -`,
    `printf '%s\\n' '${token}' | sudo bash "$f" manual '${origin}' ${id} ${job})`,
  ].join("; ");
}
