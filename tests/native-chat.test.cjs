"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: pause } = require("node:timers/promises");
const { openNativeStore } = require("../src/native-store.cjs");
const { createNativeEngine } = require("../src/native-engine.cjs");

const temporaryRoots = [];
test.after(() => { for (const root of temporaryRoots) fs.rmSync(root, { recursive: true, force: true }); });
function directory() {
  const parent = path.resolve(__dirname, "../aiTemp/native-chat");
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, "case-"));
  temporaryRoots.push(root);
  return root;
}
async function until(read, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const value = await read(); if (predicate(value)) return value; await pause(5); }
  throw new Error("Condition did not settle");
}
const abortWait = signal => new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener("abort", resolve, { once: true }); });

test("a chat turn records text, tools and a waiting approval in timeline order", async () => {
  let decision, steered = [];
  const driver = {
    async run({ turn, emitText, emitItem, requestApproval, signal }) {
      if (turn.prompt === "hold") { await abortWait(signal); return; }
      emitText("Looking ", "m1"); await emitText("first.", "m1");
      await emitItem({ key: "call-1", kind: "tool", state: "running", text: "dir", detail: { tool: "shell" } });
      decision = await requestApproval({ requestId: `ask-${turn.client_id}`, kind: "command", title: "rm build", detail: { cwd: "C:\\w" } });
      await emitItem({ key: "call-1", kind: "tool", state: "completed", text: "dir", detail: { tool: "shell", exitCode: 0 } });
      await emitText("All done.", "m2");
    },
    async steer(value) { steered.push(value); },
    async cancel() {},
  };
  const engine = await createNativeEngine({ dataRoot: directory(), drivers: { fixture: driver } });
  try {
    const session = await engine.createSession({ workspaceId: "w", harness: "fixture", root: __dirname, options: { model: "m", sandbox: "read-only" } });
    assert.deepEqual(session.options, { model: "m", sandbox: "read-only" });
    const sent = await engine.send(session.id, "do it", "c1");
    const waiting = await until(() => engine.observe(session.id, sent.turnId), value => value.needsInput);
    assert.equal(waiting.pendingApprovals, 1);
    const [pending] = await engine.pendingApprovals(session.id);
    assert.deepEqual([pending.kind, pending.state, pending.text, pending.detail.approvalKind], ["approval", "pending", "rm build", "command"]);

    const steer = await engine.steer(session.id, sent.turnId, "also tests", "s1");
    assert.deepEqual([steer.steered, steer.duplicate], [true, false]);
    assert.equal((await engine.steer(session.id, sent.turnId, "also tests", "s1")).duplicate, true);
    await assert.rejects(engine.steer(session.id, sent.turnId, "changed", "s1"), { code: "IDEMPOTENCY_CONFLICT" });
    assert.equal(steered.length, 1, "a repeated steer is not delivered twice");

    const answer = await engine.resolveApproval(session.id, "ask-c1", { decision: "decline", rationale: "keep build" });
    assert.deepEqual([answer.state, answer.delivered, answer.stale], ["declined", true, false]);
    assert.equal((await engine.resolveApproval(session.id, "ask-c1", { decision: "accept" })).stale, true, "a second answer never applies");
    await until(() => engine.observe(session.id, sent.turnId), value => value.turnState === "completed");
    assert.deepEqual(decision, { decision: "decline", rationale: "keep build" });

    const page = await engine.timeline(session.id);
    assert.deepEqual(page.items.map(item => [item.kind, item.state, item.text]), [
      ["user", "done", "do it"],
      ["assistant", "done", "Looking first."],
      ["tool", "completed", "dir"],
      ["approval", "declined", "rm build"],
      ["user", "done", "also tests"],
      ["assistant", "done", "All done."],
    ]);
    assert.equal(page.items[4].detail.steer, true);
    const older = await engine.timeline(session.id, { limit: 2 });
    assert.equal(older.items.length, 2);
    assert.equal(older.hasMore, true);
    const before = await engine.timeline(session.id, { before: older.cursor, limit: 10 });
    assert.equal(before.items.length, 4);
    assert.equal(before.hasMore, false);
    assert.ok(before.items.every(item => item.ordinal < older.cursor));
    await assert.rejects(engine.resolveApproval(session.id, "missing", { decision: "accept" }), { code: "APPROVAL_NOT_FOUND" });
    await assert.rejects(engine.resolveApproval(session.id, "ask-c1", { decision: "maybe" }), { code: "INVALID_INPUT" });

    // Cancelling while an approval waits answers it "cancel" and expires it.
    const second = await engine.send(session.id, "do it again", "c2");
    await until(() => engine.observe(session.id, second.turnId), value => value.needsInput);
    await engine.cancel(session.id, second.turnId);
    assert.deepEqual(decision, { decision: "cancel" });
    const after = await engine.timeline(session.id);
    assert.equal(after.items.find(item => item.key === "approval:ask-c1").state, "declined");
    assert.equal(after.items.find(item => item.key === "approval:ask-c2").state, "expired");
    assert.equal((await engine.pendingApprovals(session.id)).length, 0);

    // Closing cancels queued work before the running turn stops.
    const running = await engine.send(session.id, "hold", "c3");
    const queued = await engine.send(session.id, "later", "c4");
    await until(() => engine.observe(session.id, running.turnId), value => value.turnState === "running");
    const closed = await engine.closeSession(session.id);
    assert.equal(closed.cancelled, 1);
    assert.equal((await engine.observe(session.id, queued.turnId)).turnState, "cancelled");
    assert.equal((await engine.observe(session.id, running.turnId)).turnState, "cancelled");
    assert.equal((await engine.session(session.id)).state, "closed");
    await assert.rejects(engine.send(session.id, "more", "c5"), { code: "SESSION_CLOSED" });
  } finally { await engine.close(); }
});

test("native questions are turn-scoped, reject invalid answers, and expire on withdrawal or Stop", async () => {
  const replies = new Map();
  const withdraw = new AbortController();
  const fields = [{ key: "q1", type: "choice", title: "Format", description: "Which format?", options: [{ value: "Short", label: "Short", description: "" }] }];
  const driver = {
    async run({ turn, emitText, requestInput }) {
      await emitText("Before", "before");
      const reply = await requestInput({ requestId: `input-${turn.id}`, fields, ...(turn.prompt === "withdraw" ? { signal: withdraw.signal } : {}) });
      replies.set(turn.id, reply);
      if (reply.action !== "cancel") await emitText("After", "after");
    },
    async cancel() {},
  };
  const engine = await createNativeEngine({ dataRoot: directory(), drivers: { fixture: driver } });
  try {
    const create = () => engine.createSession({ workspaceId: "w", harness: "fixture", root: __dirname });
    const session = await create(), foreign = await create();
    const sent = await engine.send(session.id, "answer", "c1");
    const waiting = await until(() => engine.observe(session.id, sent.turnId), value => value.needsInput);
    const [question] = waiting.inputRequests;
    assert.equal(question.turnId, sent.turnId);
    assert.equal(waiting.pendingApprovals, 0);
    assert.equal(waiting.answer, "Before");
    assert.throws(() => engine.resolveInput(session.id, question.requestId, { action: "accept", content: { q1: "Other" } }), { code: "INVALID_INPUT" });
    assert.deepEqual(engine.resolveInput(foreign.id, question.requestId, { action: "accept", content: { q1: "Short" } }), { stale: true });
    await assert.rejects(engine.resolveApproval(session.id, question.requestId, { decision: "accept" }), { code: "APPROVAL_NOT_FOUND" });
    assert.deepEqual(engine.resolveInput(session.id, question.requestId, { action: "accept", content: { q1: "Short" } }), { stale: false });
    assert.deepEqual(engine.resolveInput(session.id, question.requestId, { action: "decline" }), { stale: true });
    await until(() => engine.observe(session.id, sent.turnId), value => value.turnState === "completed");
    assert.deepEqual(replies.get(sent.turnId), { action: "accept", content: { q1: "Short" } });
    const { items } = await engine.timeline(session.id);
    assert.deepEqual(items.slice(1).map(item => [item.kind, item.text]), [["assistant", "Before"], ["notice", "Which format?"], ["assistant", "After"]]);
    assert.ok(!JSON.stringify(items.find(item => item.kind === "notice")).includes("Short"), "the reply stays out of native storage");

    for (const prompt of ["withdraw", "stop"]) {
      const turn = await engine.send(session.id, prompt, prompt);
      const pending = await until(() => engine.observe(session.id, turn.turnId), value => value.inputRequests.length === 1);
      assert.deepEqual((await engine.observe(session.id, sent.turnId)).inputRequests, []);
      if (prompt === "withdraw") withdraw.abort();
      else await engine.cancel(session.id, turn.turnId);
      assert.deepEqual(engine.resolveInput(session.id, pending.inputRequests[0].requestId, { action: "accept", content: { q1: "Short" } }), { stale: true });
      await until(() => engine.observe(session.id, turn.turnId), value => value.turnState === (prompt === "stop" ? "cancelled" : "completed"));
      assert.deepEqual(replies.get(turn.turnId), { action: "cancel" });
    }
  } finally { await engine.close(); }
});

test("a harness without steering refuses input during a turn", async () => {
  const engine = await createNativeEngine({ dataRoot: directory(), drivers: { fixture: { async run({ signal }) { await abortWait(signal); }, async cancel() {} } } });
  try {
    const session = await engine.createSession({ workspaceId: "w", harness: "fixture", root: __dirname });
    const sent = await engine.send(session.id, "hold", "c1");
    await until(() => engine.observe(session.id, sent.turnId), value => value.turnState === "running");
    await assert.rejects(engine.steer(session.id, sent.turnId, "more", "s1"), { code: "UNSUPPORTED" });
    await engine.cancel(session.id, sent.turnId);
  } finally { await engine.close(); }
});

test("version-1 data upgrades in place and keeps its history readable", async () => {
  const dataRoot = directory();
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(dataRoot, "orchestrator.sqlite"));
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,harness TEXT NOT NULL,root TEXT NOT NULL,name TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE turns(ordinal INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,session_id TEXT NOT NULL REFERENCES sessions(id),client_id TEXT NOT NULL,digest TEXT NOT NULL,prompt TEXT NOT NULL,state TEXT NOT NULL,answer TEXT NOT NULL,error TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(session_id,client_id));
    CREATE INDEX turn_queue ON turns(session_id,state,ordinal);
    CREATE TABLE events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL REFERENCES sessions(id),turn_id TEXT,type TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE INDEX session_events ON events(session_id,sequence);
    INSERT INTO sessions VALUES('s1','w','fixture','${__dirname.replace(/'/g, "''")}','','idle','2026-01-01','2026-01-01');
    INSERT INTO turns(id,session_id,client_id,digest,prompt,state,answer,error,created_at,updated_at) VALUES('t1','s1','c1','d','first','completed','one','','2026-01-01','2026-01-01');
    INSERT INTO turns(id,session_id,client_id,digest,prompt,state,answer,error,created_at,updated_at) VALUES('t2','s1','c2','d','second','completed','two','','2026-01-02','2026-01-02');
    PRAGMA user_version=1;`);
  db.close();
  const store = await openNativeStore({ dataRoot });
  try {
    const page = await store.call("timeline", { id: "s1" });
    assert.deepEqual(page.items.map(item => [item.kind, item.text]), [["user", "first"], ["assistant", "one"], ["user", "second"], ["assistant", "two"]]);
    const row = await store.call("get", { id: "s1" });
    assert.deepEqual([row.provider_ref, row.options], ["", "{}"]);
  } finally { await store.close(); }
  const check = new DatabaseSync(path.join(dataRoot, "orchestrator.sqlite"));
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 2);
  check.close();
});

test("tool-only and blank-output turns are unconfirmed without repeating the tool", async () => {
  let runs = 0;
  const driver = {
    async run({ turn, emitText, emitItem }) {
      runs++;
      await emitItem({ key: "tool-" + turn.client_id, kind: "tool", state: "completed", text: "fixture completed", detail: { exitCode: 0 } });
      if (turn.prompt === "blank") await emitText(" \n\t ");
      if (turn.prompt === "answer") await emitText("Verified result");
    },
    async cancel() {},
  };
  const engine = await createNativeEngine({ dataRoot: directory(), drivers: { fixture: driver } });
  try {
    const sessions = [];
    for (const [prompt, expected] of [["tool only", "unknown"], ["blank", "unknown"], ["answer", "completed"]]) {
      const session = await engine.createSession({ workspaceId: "w", harness: "fixture", root: __dirname });
      sessions.push(session);
      const clientId = prompt.replaceAll(" ", "-");
      const sent = await engine.send(session.id, prompt, clientId);
      const observed = await until(() => engine.observe(session.id, sent.turnId), s => s.turnState === expected);
      assert.equal(observed.turnState, expected);
      const duplicate = await engine.send(session.id, prompt, clientId);
      assert.equal(duplicate.turnId, sent.turnId);
      assert.equal(duplicate.duplicate, true);
    }
    assert.equal(runs, 3);
    const pages = await Promise.all(sessions.map(session => engine.timeline(session.id)));
    for (const page of pages) assert.equal(page.items.filter(item => item.kind === "tool").length, 1);
    assert.ok(pages[2].items.some(item => item.kind === "assistant" && item.text === "Verified result"));
  } finally { await engine.close(); }
});
