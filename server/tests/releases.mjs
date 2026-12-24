import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync,mkdtempSync,rmSync,readdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";
import {agentRelease,installCommand} from "../src/releases.js";
import lock from "../src/release-lock.json" with {type:"json"};

const installer = fileURLToPath(new URL("../../install.sh",import.meta.url));
const script = readFileSync(installer);
const base = "https://github.com/milo-dev-tools/featherprobe/releases/";
const tag = "featherprobe-agent-v" + lock.agent.version;
const panel = "https://example.invalid:1234";
const token = "fp_Test-ABC_12";
const id = "srv_abc123";

test("panel and installer point to the same version, script digest and architectures",()=>{
  assert.equal(lock.repository,"milo-dev-tools/featherprobe");
  assert.equal(agentRelease.version,lock.agent.version);
  assert.equal(agentRelease.page,base+"tag/"+tag);
  assert.ok(readFileSync(new URL("../public/index.html",import.meta.url),"utf8")
    .includes('id="bundled-agent-version">'+lock.agent.version+'</span>'));
  assert.deepEqual(script,readFileSync(new URL("../public/install.sh",import.meta.url)));
  assert.equal(createHash("sha256").update(script).digest("hex"),lock.agent.installer_sha256);
  assert.ok(script.includes("\nAGENT_VERSION="+lock.agent.version+"\n"));
  assert.ok(script.includes(base+"download/featherprobe-agent-v$AGENT_VERSION/featherprobe-agent-$ASSET_ARCH"));
  for (const arch of ["aarch64","x86_64"]) {
    const file = lock.files["/agent/featherprobe-agent-"+arch];
    assert.equal(file.tag,tag);
    assert.ok(script.includes("\nSHA256_"+arch.toUpperCase()+"="+file.sha256+"\n"));
  }
});

test("SSH collectors share the Agent tag and remain separate from automatic installation",()=>{
  assert.ok(!script.includes("featherprobe-ssh-summary"));
  for (const arch of ["aarch64","x86_64"]) {
    const name = "featherprobe-ssh-summary-"+arch;
    const file = lock.collectors[name], checksum = lock.collectors[name+".sha256"];
    assert.equal(file.name,name);
    assert.equal(file.tag,tag);
    assert.match(file.sha256,/^[0-9a-f]{64}$/);
    assert.ok(file.bytes>0 && file.bytes<=4*1024*1024);
    const line = file.sha256+"  "+name+"\n";
    assert.deepEqual(checksum,{name:name+".sha256",tag,bytes:line.length,
      sha256:createHash("sha256").update(line).digest("hex")});
  }
});

test("enrollment inputs are validated before shell command generation",()=>{
  for (const args of [
    [panel+"/path",id,token,5], ["https://a'b.invalid",id,token,5],
    [panel,id+";exit",token,5], [panel,id,token+"$(date)",5], [panel,id,token,10],
  ]) assert.throws(()=>installCommand(...args,false));
});

// Use shell functions so the commands cannot contact GitHub or invoke sudo.
function simulate(command,corrupt=false) {
  const dir = mkdtempSync(join(tmpdir(),"featherprobe-release-"));
  try {
    const mock = `
      curl() {
        printf 'download %s\\n' "$*"
        while [ "$#" -gt 0 ] && [ "$1" != "-o" ]; do shift; done
        [ "$2" = "$f" ] || return 3
        if [ "$CORRUPT" = 1 ]; then printf invalid > "$f"; else cp "$INSTALLER" "$f"; fi
      }
      sudo() {
        [ "$1" = bash ] && [ "$2" = "$f" ] && cmp -s "$f" "$INSTALLER" || return 5
        shift 2
        printf 'installer %s\\n' "$*"
      }
    `;
    const result = spawnSync("/bin/sh",["-c",mock+command],{
      encoding:"utf8",env:{PATH:process.env.PATH,TMPDIR:dir,INSTALLER:installer,CORRUPT:corrupt?"1":"0"},
    });
    assert.deepEqual(readdirSync(dir),[]);
    const download = result.stdout.split("\n")[0];
    assert.ok(download.includes(base+"download/"+tag+"/install.sh"));
    assert.ok(download.includes("--max-redirs 1"));
    for (const arg of [token,id,panel]) assert.ok(!download.includes(arg));
    return result;
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
}

test("first install, upgrade and authorization preserve the selected arguments",()=>{
  for (const [command,args] of [
    [installCommand(panel,id,token,2,true),`--server ${panel} --id ${id} --token ${token} --interval 2 --allow-plugin-install`],
    [installCommand(panel,id,token,5,false),`--server ${panel} --id ${id} --token ${token} --interval 5`],
    [agentRelease.upgrade,"--upgrade"],
    [agentRelease.authorize,"--upgrade --allow-plugin-install"],
  ]) {
    const result = simulate(command);
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.stdout.trim().split("\n").at(-1),"installer "+args);
  }
});

test("a changed installer cannot reach sudo",()=>{
  const result = simulate(agentRelease.upgrade,true);
  assert.notEqual(result.status,0);
  assert.doesNotMatch(result.stdout,/^installer /m);
});
