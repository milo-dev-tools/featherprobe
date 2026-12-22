// Offline only. Never put key material on the command line or log decrypted rows.
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export async function decryptArchive(bytes, secret) {
  const header = Buffer.from("NPAG1");
  if (typeof secret !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(secret) ||
      Buffer.from(secret,"base64").toString("base64") !== secret)
    throw Error("Invalid AUDIT_ARCHIVE_KEY");
  const file = Buffer.from(bytes);
  if (file.length < header.length + 12 + 16 || !header.equals(file.subarray(0,header.length)))
    throw Error("Invalid archive");
  const key = await crypto.subtle.importKey("raw",Buffer.from(secret,"base64"),"AES-GCM",false,["decrypt"]);
  const start = header.length + 12;
  const data = await crypto.subtle.decrypt({
    name:"AES-GCM", iv:file.subarray(header.length,start), additionalData:header, tagLength:128,
  },key,file.subarray(start));
  const archive = JSON.parse(new TextDecoder("utf-8",{ fatal:true }).decode(data));
  if (archive?.version !== 1 || !Array.isArray(archive.rows)) throw Error("Invalid archive format");
  return archive;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input,output,...extra] = process.argv.slice(2);
  if (!input || extra.length) {
    console.error("Usage: node scripts/decrypt-archive.mjs <archive.npag> [output.json]");
    process.exitCode = 2;
  } else {
    try {
      const archive = await decryptArchive(await readFile(input),process.env.AUDIT_ARCHIVE_KEY);
      if (output) {
        await writeFile(output,JSON.stringify(archive,null,2) + "\n",{ flag:"wx", mode:0o600 });
      }
      console.log("Verified " + archive.rows.length + " rows" + (output ? " and wrote private JSON." : "."));
    } catch (error) {
      console.error(error.code === "EEXIST" ? "Refusing to overwrite an existing file." :
        "Archive verification or file access failed. Check AUDIT_ARCHIVE_KEY and the input and output files.");
      process.exitCode = 1;
    }
  }
}
