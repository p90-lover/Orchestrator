"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { ASSET, FILES, buildNativeBundle } = require("../scripts/package-native-plugin.cjs");

const commit = "a".repeat(40);
const read = file => readFileSync(resolve(__dirname, "..", file), "utf8").replaceAll("\r\n", "\n");

test("an exact native revision produces a reproducible, self-contained module bundle", () => {
  const first = buildNativeBundle(commit, read);
  assert.deepEqual(first, buildNativeBundle(commit, read));
  const bundle = JSON.parse(first.payload);
  assert.equal(ASSET, "orchestrator-native-v1.json");
  assert.equal(first.sha256, createHash("sha256").update(first.payload).digest("hex"));
  assert.equal(bundle.commit, commit);
  assert.deepEqual([bundle.format, bundle.nativeApi, bundle.storeSchema], [1, 1, 2]);
  assert.deepEqual(Object.keys(bundle.files), FILES);
  for (const source of Object.values(bundle.files)) {
    for (const [, name] of source.matchAll(/require\("\.\/([^"/]+)"\)/g)) assert.ok(FILES.includes(name), name);
  }
});

test("packaging fails on an ambiguous revision, unknown schema, or non-module content", () => {
  assert.throws(() => buildNativeBundle("main", read), /full source commit/);
  assert.throws(() => buildNativeBundle(commit, file => file.endsWith("-worker.cjs") ? "const SCHEMA_VERSION = 3;" : read(file)), /schema changed/);
  assert.throws(() => buildNativeBundle(commit, file => file.endsWith("codex-driver.cjs") ? "const =" : read(file)), SyntaxError);
});
