import {version} from "./project-contract.js";

// Agent releases use a separate key and signing domain from plugin manifests.
export const AGENT_PUBLIC_KEY = "ee28537a3cd67a39089c2c352b32e4ada742e470142fbc1a67c515f9c63b7b2a";
export const AGENT_REPO = "milo-dev-tools/featherprobe";
const digests = ["installer_sha256", "x86_64_sha256", "aarch64_sha256"];
const hex = s => Uint8Array.from(s.match(/../g), pair => parseInt(pair, 16));

export function agentManifestMessage(fields) {
  if (fields?.schema !== 1 || fields.repository !== AGENT_REPO || !version(fields.version) ||
      digests.some(k => typeof fields[k] !== "string" || !/^[0-9a-f]{64}$/.test(fields[k])) ||
      Object.keys(fields).length !== 6) throw Error("Invalid Agent manifest");
  return new TextEncoder().encode(["featherprobe-agent-release-v1", fields.schema, fields.repository,
    fields.version, ...digests.map(k => fields[k]), ""].join("\n"));
}

export async function verifyAgentManifest(manifest) {
  const {signature, ...fields} = manifest;
  if (typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature))
    throw Error("Invalid Agent signature");
  const message = agentManifestMessage(fields);
  const key = await crypto.subtle.importKey("raw", hex(AGENT_PUBLIC_KEY), "Ed25519", false, ["verify"]);
  if (!await crypto.subtle.verify("Ed25519", key, hex(signature), message))
    throw Error("Agent signature mismatch");
  return fields;
}
