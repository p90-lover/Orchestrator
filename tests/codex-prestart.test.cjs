"use strict";

// Starting Codex before a chat's first message, and giving a cold `codex app-server` time to start.
// Found in Coding Agent's Runtime › Chats (2026-12-02): every chat started its own Codex only when
// its first message was sent, and the 30 s request limit, meant for a running Codex, failed that
// message when the cold start took longer (measured 2.6 s warm, 13.7-27.6 s cold, over 30 s while
// the app was starting): "Harness execution failed" after 37 s.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: pause } = require("node:timers/promises");
const { createJsonLineClient } = require("../src/json-line-client.cjs");
const { createCodexDriver } = require("../src/codex-driver.cjs");
const { createNativeEngine } = require("../src/native-engine.cjs");

const peerLaunch = { executable: process.execPath, args: [path.join(__dirname, "fixtures/json-peer.cjs")], cwd: __dirname, env: { ...process.env } };
const temporaryRoots = [];
test.after(() => { for (const root of temporaryRoots) fs.rmSync(root, { recursive: true, force: true }); });
function directory() {
  const parent = path.resolve(__dirname, "../aiTemp/codex-prestart");
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, "case-"));
  temporaryRoots.push(root);
  return root;
}
async function until(read, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const value = await read(); if (predicate(value)) return value; await pause(5); }
  throw new Error("Condition did not settle");
}

test("one request can wait longer than the client's own limit; the rest keep it", async t => {
  const client = createJsonLineClient({ ...peerLaunch, requestTimeoutMs: 100 });
  t.after(() => client.close());
  assert.equal(await client.request("slow", { ms: 300 }, { timeoutMs: 5000 }), "late");
  await assert.rejects(client.request("slow", { ms: 300 }), { code: "DRIVER_TIMEOUT" });
});

// A scripted `codex app-server` that records each request and the time limit it was sent with.
function scriptedCodex() {
  let hooks, turns = 0;
  const peer = {
    requests: [],
    createClient(options) {
      hooks = options;
      return {
        async request(method, params, { timeoutMs = null } = {}) {
          peer.requests.push([method, timeoutMs]);
          if (method === "initialize") return {};
          if (method === "thread/start" || method === "thread/resume") return { thread: { id: "thread-1" } };
          if (method === "turn/start") {
            const id = `turn-${++turns}`;
            setImmediate(() => hooks.onNotification("turn/completed", { threadId: "thread-1", turn: { id, status: "completed", error: null } }));
            return { turn: { id } };
          }
          throw new Error(`Unexpected request ${method}`);
        },
        notify() {},
        async close() { hooks.onClose(new Error("closed")); },
      };
    },
  };
  return peer;
}
const session = { id: "session-1", root: __dirname, options: {} };
const runTurn = driver => driver.run({ session, turn: { id: "local", prompt: "hello", client_id: "client" }, signal: new AbortController().signal,
  emitText: async () => {}, emitItem: async () => {}, setProviderRef: async () => {} });

test("prepare starts Codex and opens the thread, and the first turn reuses that connection", async () => {
  const peer = scriptedCodex();
  let launches = 0;
  const driver = createCodexDriver({ launch: async () => { launches += 1; return {}; }, createClient: options => peer.createClient(options), startTimeoutMs: 120000 });
  await driver.prepare({ session });
  assert.deepEqual(peer.requests, [["initialize", 120000], ["thread/start", 120000]], "start-up requests get the start-up limit");
  await runTurn(driver);
  assert.equal(launches, 1, "one Codex for the session");
  assert.deepEqual(peer.requests.map(([method]) => method), ["initialize", "thread/start", "turn/start"]);
  assert.deepEqual(peer.requests.at(-1), ["turn/start", null], "a running Codex keeps the client's own limit");
  await driver.close();
  await assert.rejects(driver.prepare({ session }), { code: "DRIVER_CLOSED" });
});

for (const phase of ["initialize", "thread/start"]) {
  test(`Stop cancels an unsent turn while Codex waits on ${phase}`, async () => {
    const peer = scriptedCodex();
    const hold = Promise.withResolvers();
    const sent = [];
    let waiting = false;
    const driver = createCodexDriver({ launch: async () => ({}), createClient(options) {
      const client = peer.createClient(options);
      return { ...client, async request(method, params, options) {
        if (method === phase) { waiting = true; await hold.promise; }
        if (method === "turn/start") sent.push(params.input[0].text);
        return client.request(method, params, options);
      } };
    } });
    const engine = await createNativeEngine({ dataRoot: directory(), drivers: { codex: driver } });
    try {
      const opened = await engine.createSession({ workspaceId: "workspace", harness: "codex", root: __dirname });
      const first = await engine.send(opened.id, "cancel this", "first");
      await until(() => waiting, Boolean);
      const queued = await engine.send(opened.id, "keep this", "second");
      const stopped = await Promise.race([engine.cancel(opened.id, first.turnId), pause(4000, null, { ref: false })]);
      assert.deepEqual(stopped, { turnId: first.turnId, state: "cancelled" }, "Stop must settle before Codex is ready");
      assert.deepEqual(sent, []);
      hold.resolve();
      await until(() => engine.observe(opened.id, queued.turnId), value => value.turnState === "completed");
      assert.equal((await engine.observe(opened.id, first.turnId)).turnState, "cancelled");
      assert.deepEqual(sent, ["keep this"]);
      assert.deepEqual(peer.requests.map(([method]) => method), ["initialize", "thread/start", "turn/start"]);
    } finally {
      hold.resolve();
      await engine.close();
    }
  });
}

test("a Codex that never started says why in the person's terms; a host's own refusal stays as it is", async () => {
  const timingOut = createCodexDriver({ launch: async () => ({}), createClient: options => ({
    async request() { throw Object.assign(new Error("Harness request outcome is unknown"), { code: "DRIVER_TIMEOUT" }); },
    notify() {}, async close() { options.onClose(new Error("closed")); },
  }) });
  await assert.rejects(runTurn(timingOut), error => error.code === "DRIVER_TIMEOUT" && error.readable === true
    && error.message === "Codex didn't start within 3 minutes, so nothing was sent. Send the message again.");
  await timingOut.close();
  const refusal = Object.assign(new Error("CPA isn't running, so Codex has no model to use"), { code: "CPA_UNAVAILABLE", readable: true });
  const refused = createCodexDriver({ launch: async () => { throw refusal; } });
  await assert.rejects(runTurn(refused), error => error === refusal);
  await refused.close();
});

test("the engine prepares an open session's driver, and shows only a failure written for the person", async t => {
  const prepared = [];
  const failures = [Object.assign(new Error("Codex didn't start within 3 minutes, so nothing was sent."), { code: "DRIVER_TIMEOUT", readable: true }), new Error("private driver detail")];
  const fixture = { async run() { throw failures.shift(); }, async cancel() {}, async prepare({ session: opened }) { prepared.push([opened.id, opened.root, opened.options]); } };
  const engine = await createNativeEngine({ dataRoot: directory(), drivers: { fixture, plain: { async run() {}, async cancel() {} } } });
  t.after(() => engine.close());
  const opened = await engine.createSession({ workspaceId: "workspace", harness: "fixture", root: __dirname, options: { model: "m" } });
  assert.equal(await engine.prepare(opened.id), true);
  assert.deepEqual(prepared, [[opened.id, __dirname, { model: "m" }]]);
  const plain = await engine.createSession({ workspaceId: "workspace", harness: "plain", root: __dirname });
  assert.equal(await engine.prepare(plain.id), false, "a driver that connects only when a turn runs");

  const first = await engine.send(opened.id, "one", "client-1");
  assert.equal((await until(() => engine.observe(opened.id, first.turnId), value => value.turnState === "failed")).error,
    "Codex didn't start within 3 minutes, so nothing was sent.");
  const second = await engine.send(opened.id, "two", "client-2");
  assert.equal((await until(() => engine.observe(opened.id, second.turnId), value => value.turnState === "failed")).error, "Harness execution failed");
  assert.doesNotMatch(JSON.stringify(await engine.events(opened.id)), /private driver detail/);

  await engine.closeSession(opened.id);
  assert.equal(await engine.prepare(opened.id), false, "a closed session");
  assert.equal(prepared.length, 1);
});
