import lock from "./release-lock.json" with { type:"json" };
import { AGENT_REPO as REPO } from "./agent-manifest.js";
import { version as validVersion } from "./project-contract.js";

export const bundledAgent = Object.freeze({
  ...lock.agent,
  x86_64_sha256: lock.files["/agent/featherprobe-agent-x86_64"].sha256,
  aarch64_sha256: lock.files["/agent/featherprobe-agent-aarch64"].sha256,
});
if (lock.repository !== REPO) throw Error("Invalid Agent repository");
const root = "https://github.com/" + REPO + "/releases/";

// Only the known old alias needs the transition wrapper on first install.
// Both files are pinned independently. Never send enrollment values to curl.
const migrationDigest = "6e05d50da76415b7d4242c4f57f02e9ab287cf6e9460a50d0dcee477265604a0";
function command(pin, args, panel = null, mode = "enroll") {
  const { version, installer_sha256: digest } = pin;
  if (!validVersion(version) || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))
    throw Error("Invalid Agent release");
  const tag = "featherprobe-agent-v" + version;
  const release = version === bundledAgent.version ? "" : ` --release ${version} ${digest}`;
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
    steps.push(helper, `sudo bash "$m" "$f" migrate${release} "$p" __NODE__)`);
  } else if (mode === "reissue") {
    // Avoid recording the replacement credential in sudo's argument log.
    steps.push(helper, `printf '%s\\n' '${args.token}' | sudo bash "$m" "$f" reissue${release} "$p" ${args.id} ${args.seconds} ${args.allow ? 1 : 0})`);
  } else {
    steps.push(`set -- ${args}`, `if [ -L /usr/local/bin/featherprobe-agent ]; then ${helper}; sudo bash "$m" "$f" enroll${release} "$@"; else sudo bash "$f" "$@"; fi)`);
  }
  return steps.join("; ");
}

export function installCommand(origin, id, token, seconds, allow, reissue = false, pin = bundledAgent) {
  const url = new URL(origin);
  if (url.origin !== origin || !["http:","https:"].includes(url.protocol) || origin.includes("'") ||
      !/^srv_[a-z0-9]+$/.test(id) || !/^fp_[a-zA-Z0-9_-]+$/.test(token) || ![2,5].includes(seconds))
    throw Error("Invalid installer parameters");
  if (reissue && url.protocol === "https:") return command(pin, {id,token,seconds,allow},origin,"reissue");
  return command(pin, `--server '${origin}' --id ${id} --token ${token} --interval ${seconds}${allow?" --allow-plugin-install":""}`, url.protocol === "https:" ? origin : null);
}

export function buildAgentRelease(pin) {
  return {
    version: pin.version, page: root + "tag/featherprobe-agent-v" + pin.version,
    migrate: command(pin, "", "__PANEL__", "migrate"),
    upgrade: command(pin, "--upgrade"),
    authorize: command(pin, "--upgrade --allow-plugin-install"),
  };
}
export const agentRelease = buildAgentRelease(bundledAgent);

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
