"use strict";

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Script } = require("node:vm");
const { wrap } = require("node:module");

const ASSET = "orchestrator-native-v1.json";
const FILES = Object.freeze([
  "native-engine.cjs", "native-store.cjs", "native-store-worker.cjs",
  "turn-output.cjs", "codex-driver.cjs", "json-line-client.cjs",
]);
const VERSION = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})(?:-alpha\.([1-9]\d{0,4}))?$/u;
const LIMIT = 512 * 1024;

function buildNativeBundle(commit, read) {
  if (!/^[0-9a-f]{40}$/u.test(commit)) throw new Error("Expected a full source commit");
  const { version } = JSON.parse(read("package.json"));
  if (typeof version !== "string" || !VERSION.test(version)) throw new Error("Unsupported native plugin version");
  const files = Object.fromEntries(FILES.map(name => [name, read(`src/${name}`)]));
  for (const [name, source] of Object.entries(files)) {
    if (typeof source !== "string" || !source.length) throw new Error(`Missing module: ${name}`);
    new Script(wrap(source), { filename: name });
  }
  if (!/^const SCHEMA_VERSION = 2;$/mu.test(files["native-store-worker.cjs"])) {
    throw new Error("Storage schema changed; publish a new compatible bundle format first");
  }
  const payload = Buffer.from(`${JSON.stringify({ format: 1, nativeApi: 1, storeSchema: 2, version, commit, files })}\n`);
  if (payload.length > LIMIT) throw new Error("Native bundle exceeds the host's size limit");
  return { version, payload, sha256: createHash("sha256").update(payload).digest("hex") };
}

function main(out) {
  if (!out || !path.isAbsolute(out)) throw new Error("Pass an absolute output directory");
  const cwd = path.resolve(__dirname, "..");
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  const commit = git("rev-parse", "HEAD").trim();
  const { version, payload, sha256 } = buildNativeBundle(commit, file => git("show", `${commit}:${file}`));
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, ASSET), payload, { flag: "wx" });
  fs.writeFileSync(path.join(out, "SHA256SUMS.txt"), `${sha256}  ${ASSET}\n`, { flag: "wx" });
  console.log(`v${version} ${commit} ${sha256}`);
}

if (require.main === module) {
  try { main(process.argv[2]); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { ASSET, FILES, buildNativeBundle };
