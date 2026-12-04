"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: pause } = require("node:timers/promises");
const { createNativeEngine } = require("../src/native-engine.cjs");

async function fixture(maxActiveSessions, run) {
  const parent = path.resolve(__dirname, "../aiTemp/native-scheduler");
  fs.mkdirSync(parent, { recursive: true });
  const dataRoot = fs.mkdtempSync(path.join(parent, "case-"));
  let engine;
  try {
    engine = await createNativeEngine({ dataRoot, maxActiveSessions, drivers: { fixture: { run, async cancel() {} } } });
  } catch (error) {
    fs.rmSync(dataRoot, { recursive: true, force: true });
    throw error;
  }
  return {
    engine,
    create: () => engine.createSession({ workspaceId: "w", harness: "fixture", root: __dirname }),
    async close() {
      try { await engine.close(); }
      finally { fs.rmSync(dataRoot, { recursive: true, force: true }); }
    },
  };
}

async function until(read, predicate = Boolean, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const current = await read();
    if (predicate(current)) return current;
    await pause(5);
  } while (Date.now() < deadline);
  assert.fail("Condition did not settle");
}

test("a backlogged session yields to waiting peers after settling one turn", async () => {
  const release = Promise.withResolvers(), started = [];
  const f = await fixture(1, async ({ session, turn, setProviderRef }) => {
    started.push({ prompt: turn.prompt, providerRef: session.providerRef });
    if (turn.prompt === "hot-1") {
      await release.promise;
      await setProviderRef("same-provider-thread");
    }
  });
  const { engine } = f;
  try {
    const [hot, peerA, peerB] = await Promise.all([f.create(), f.create(), f.create()]);
    await engine.send(hot.id, "hot-1", "hot-1");
    await until(() => started.length === 1);
    await engine.send(hot.id, "hot-2", "hot-2");
    const last = await engine.send(hot.id, "hot-3", "hot-3");
    await engine.send(peerA.id, "peer-A", "peer-a");
    await engine.send(peerB.id, "peer-B", "peer-b");
    release.resolve();
    await until(() => engine.observe(hot.id, last.turnId), value => value.turnState === "completed");
    assert.deepEqual(started.map(value => value.prompt), ["hot-1", "peer-A", "peer-B", "hot-2", "hot-3"]);
    assert.equal(started[3].providerRef, "same-provider-thread");
    assert.equal(started[4].providerRef, "same-provider-thread");
  } finally { release.resolve(); await f.close(); }
});

for (const holdApproval of [false, true]) {
  const label = holdApproval ? "while a tool approval remains pending" : "with all slots runnable";
  test(`30 engine slots serve 64 sessions ${label}`, async () => {
    const capacity = 30, count = 64, release = Promise.withResolvers();
    const starts = new Map(), active = new Set();
    let peak = 0, decision;
    const f = await fixture(capacity, async ({ session, turn, requestApproval, emitText }) => {
      starts.set(session.id, (starts.get(session.id) || 0) + 1);
      assert.ok(!active.has(session.id), "a session must not run twice");
      active.add(session.id);
      peak = Math.max(peak, active.size);
      try {
        if (turn.prompt === "needs approval") {
          decision = await requestApproval({ requestId: "approval-1", kind: "command", title: "Fixture approval" });
        } else {
          await release.promise;
          await emitText(turn.prompt);
        }
      } finally { active.delete(session.id); }
    });
    const { engine } = f;
    try {
      const sessions = await Promise.all(Array.from({ length: count }, () => f.create()));
      const held = holdApproval ? sessions.shift() : null;
      const blocked = held ? await engine.send(held.id, "needs approval", "blocked") : null;
      if (held) await until(() => engine.observe(held.id, blocked.turnId), value => value.needsInput);
      const sent = await Promise.all(sessions.map((session, index) => engine.send(session.id, `peer-${index}`, "test")));
      await until(() => active.size === capacity);
      assert.equal(starts.size, capacity, "excess work must remain queued");
      release.resolve();
      const status = await until(() => Promise.all(sessions.map((session, index) => engine.observe(session.id, sent[index].turnId))),
        values => values.every(value => value.turnState === "completed"));
      assert.deepEqual(status.map(value => value.answer), sessions.map((_, index) => `peer-${index}`));
      assert.equal(starts.size, count);
      assert.ok([...starts.values()].every(calls => calls === 1));
      assert.equal(peak, capacity);
      if (held) {
        assert.equal((await engine.observe(held.id, blocked.turnId)).pendingApprovals, 1);
        assert.equal(decision, undefined, "other completions cannot imply approval");
        const resolved = await engine.resolveApproval(held.id, "approval-1", { decision: "decline" });
        assert.equal(resolved.delivered, true);
        await until(() => engine.observe(held.id, blocked.turnId), value => value.turnState === "completed");
        assert.deepEqual(decision, { decision: "decline", rationale: "" });
      }
    } finally { release.resolve(); await f.close(); }
  });
}

test("an uncertain turn never retries and does not stop other sessions from progressing", async () => {
  const release = Promise.withResolvers(), started = [];
  const f = await fixture(1, async ({ turn }) => {
    started.push(turn.prompt);
    if (turn.prompt === "uncertain") {
      await release.promise;
      throw Object.assign(new Error("test transport interruption"), { code: "TRANSPORT_ERROR" });
    }
  });
  const { engine } = f;
  try {
    const [interrupted, peer] = await Promise.all([f.create(), f.create()]);
    const first = await engine.send(interrupted.id, "uncertain", "first");
    await until(() => started.length === 1);
    const later = await engine.send(interrupted.id, "wait behind uncertain", "later");
    const other = await engine.send(peer.id, "peer", "other");
    release.resolve();
    await until(() => engine.observe(peer.id, other.turnId), value => value.turnState === "completed");
    assert.equal((await engine.recover(interrupted.id, first.turnId)).recovery, "unresolved");
    assert.equal((await engine.observe(interrupted.id, later.turnId)).turnState, "queued");
    assert.deepEqual(started, ["uncertain", "peer"]);
  } finally { release.resolve(); await f.close(); }
});
