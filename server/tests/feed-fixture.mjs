// Only public responses are available to the test Worker on this loopback origin.
import {once} from "node:events";
import {createServer} from "node:http";
import {sha256} from "../src/plugin-release.js";

export async function snapshot(plugins) {
  return {schema_version:1,revision:await sha256(JSON.stringify(plugins)),plugins};
}

export async function serveFixture(read) {
  const server = createServer((req,res)=>{
    if (req.method !== "GET") return res.writeHead(405).end();
    const value = read(req.url);
    if (!value) return res.writeHead(404).end();
    if (Buffer.isBuffer(value)) return res.writeHead(200,{"content-type":"image/jpeg"}).end(value);
    if (value.revision) res.setHeader("etag",'"'+value.revision+'"');
    res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(value));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  return {
    base:"http://127.0.0.1:"+server.address().port,
    close(){server.close();server.closeAllConnections();},
  };
}
