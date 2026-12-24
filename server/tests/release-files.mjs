import assert from "node:assert/strict";
import { test } from "node:test";
import { catalog } from "../src/plugins.js";
import lock from "../src/release-lock.json" with { type:"json" };

test("only current signed catalog releases have pinned files", async () => {
  const expected = {};
  for (const arch of ["aarch64","x86_64"]) {
    for (const ext of ["",".sha256"])
      expected["/agent/featherprobe-agent-" + arch + ext] = "featherprobe-agent-v" + lock.agent.version;
  }
  for (const plugin of (await catalog().json()).plugins) {
    const {id,version,artifacts} = plugin;
    const tag = id + "-v" + version;
    let base = "/plugins/" + id.slice("featherprobe-".length) + "/";
    if (id !== "featherprobe-media") {
      base += version + "/";
      expected[base + "plugin.json"] = expected[base + "plugin.json.sig"] = tag;
      assert.equal(lock.files[base + "plugin.json"].sha256, plugin.descriptor_sha256);
    }
    for (const arch of ["linux-aarch64","linux-x86_64"]) {
      const key = base + id + "-" + arch;
      expected[key] = tag;
      assert.equal(lock.files[key].bytes, artifacts[arch].bytes);
      assert.equal(lock.files[key].sha256, artifacts[arch].sha256);
    }
  }
  assert.ok(Object.values(lock.files).every(item=>item.tag.startsWith("featherprobe-")));
  assert.deepEqual(Object.keys(lock.files).sort(), Object.keys(expected).sort());
  for (const [target,tag] of Object.entries(expected)) {
    assert.equal(lock.files[target].tag,tag);
    assert.equal(lock.files[target].name,target.split("/").at(-1));
  }
});
