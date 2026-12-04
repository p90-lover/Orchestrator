"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { createNativeEngine } = require("../src/native-engine.cjs");

for (const sameSession of [true, false]) {
  const queue = sameSession ? "same session" : "a different session";
  test(`temporarily full storage does not strand a queued turn in ${queue}`, { timeout: 15000 }, async () => {
    const parent = path.resolve(__dirname, "../aiTemp/native-store-pressure");
    fs.mkdirSync(parent, { recursive: true });
    const dataRoot = fs.mkdtempSync(path.join(parent, "case-"));
    const gate = Promise.withResolvers(), started = Promise.withResolvers(), burst = Promise.withResolvers();
    let engine, arm = false;
    const calls = [];
    try {
      engine = await createNativeEngine({ dataRoot, maxActiveSessions: 1, drivers: { fixture: {
        async run({ turn }) {
          calls.push(turn.prompt);
          if (turn.prompt === "first") { started.resolve(); await gate.promise; }
        },
        async cancel() {},
      } } });
      const create = () => engine.createSession({ workspaceId: "synthetic", harness: "fixture", root: __dirname });
      const a = await create(), b = sameSession ? a : await create();
      engine.watch(({ sessionId }) => {
        if (!arm || sessionId !== a.id) return;
        arm = false;
        // Fill storage while the completed turn still owns the last slot,
        // before either the next claim or opening a different queued session.
        burst.resolve(Promise.allSettled(Array.from({ length: 128 }, () => engine.observe(a.id))));
      });
      await engine.send(a.id, "first", "first");
      await started.promise;
      const accepted = await engine.send(b.id, "later", "later");
      arm = true;
      gate.resolve();
      const results = await burst.promise;
      assert.equal(results.filter(result => result.status === "fulfilled").length, 128);
      const deadline = Date.now() + 5000;
      let state;
      do {
        state = (await engine.observe(b.id, accepted.turnId)).turnState;
        if (state === "completed") break;
        await delay(10);
      } while (Date.now() < deadline);
      assert.equal(state, "completed");
      assert.deepEqual(calls, ["first", "later"]);
    } finally {
      gate.resolve();
      try { await engine?.close(); }
      finally { fs.rmSync(dataRoot, { recursive: true, force: true }); }
    }
  });
}
