"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createCodexDriver, itemRecord } = require("../src/codex-driver.cjs");

// A scripted stand-in for `codex app-server`. `onTurn(id, peer)` plays the
// harness side of each turn; the test reads what the driver sent back.
function fakePeer({ onTurn = (id, peer) => peer.complete(id), ack = id => ({ turn: { id } }) } = {}) {
  let hooks, turns = 0;
  const peer = {
    requests: [], notifications: [], closed: 0,
    emit(method, params) { hooks.onNotification(method, { threadId: "thread-1", ...params }); },
    complete(id, status = "completed", error = null) { peer.emit("turn/completed", { turn: { id, status, error } }); },
    ask(method, params, rpcId) { return hooks.onRequest(method, { threadId: "thread-1", ...params }, rpcId); },
    createClient(options) {
      hooks = options;
      return {
        async request(method, params) {
          peer.requests.push({ method, params });
          if (method === "initialize") return {};
          if (method === "thread/start" || method === "thread/resume") return { thread: { id: "thread-1" } };
          if (method === "turn/start") {
            const id = `turn-${++turns}`;
            setImmediate(() => onTurn(id, peer));
            return ack(id);
          }
          if (method === "turn/steer") return { turnId: params.expectedTurnId };
          if (method === "turn/interrupt") { setImmediate(() => peer.complete(params.turnId, "interrupted")); return {}; }
          throw new Error(`Unexpected request ${method}`);
        },
        notify(method) { peer.notifications.push(method); },
        async close() { peer.closed += 1; hooks.onClose(new Error("closed")); },
      };
    },
  };
  return peer;
}
const session = { id: "session-1", root: __dirname, options: {} };
const run = (driver, extra = {}) => driver.run({ session, turn: { id: extra.id ?? "local", prompt: "synthetic prompt", client_id: "client" },
  signal: extra.signal ?? new AbortController().signal, emitText: extra.emitText ?? (async () => {}), emitItem: extra.emitItem ?? (async () => {}),
  requestApproval: extra.requestApproval, requestInput: extra.requestInput, setProviderRef: extra.setProviderRef });

test("direct Codex protocol owns one persistent thread and streams each message as its own segment", async () => {
  const peer = fakePeer({ onTurn(id, p) {
    p.emit("item/agentMessage/delta", { turnId: id, itemId: "msg-a", delta: "hello" });
    p.emit("item/agentMessage/delta", { threadId: "other-thread", turnId: id, itemId: "msg-a", delta: "foreign" });
    p.emit("item/agentMessage/delta", { turnId: "old-turn", itemId: "msg-a", delta: "stale" });
    p.emit("item/agentMessage/delta", { turnId: id, itemId: "msg-b", delta: "again" });
    p.complete(id);
  } });
  const refs = [];
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options), model: "synthetic-model" });
  const output = [];
  for (let i = 0; i < 2; i += 1) await run(driver, { id: `local-${i}`, emitText: async (text, segment) => output.push([segment, text]), setProviderRef: async ref => refs.push(ref) });
  assert.deepEqual(output, [["msg-a", "hello"], ["msg-b", "again"], ["msg-a", "hello"], ["msg-b", "again"]]);
  const starts = peer.requests.filter(request => request.method === "thread/start");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].params.ephemeral, false);
  assert.equal(starts[0].params.sandbox, "workspace-write");
  assert.equal(starts[0].params.approvalPolicy, "on-request");
  assert.equal(starts[0].params.model, "synthetic-model");
  assert.deepEqual(refs, ["thread-1"], "the thread is saved once, after its first turn is accepted");
  assert.deepEqual(peer.notifications, ["initialized"]);
  assert.equal(driver.capabilities.productionReady, false);
  await driver.close();
});

test("a host without question cards declines native questions without pausing the turn", { timeout: 2_000 }, async t => {
  let answer;
  const peer = fakePeer({ async onTurn(turnId, p) {
    try {
      answer = await p.ask("item/tool/requestUserInput", { turnId, itemId: "hidden-question",
        questions: [{ id: "choice", header: "Length", question: "How long?", options: [{ label: "Short", description: "Brief" }] }] }, 12);
    } finally { p.complete(turnId); }
  } });
  const driver = createCodexDriver({ launch: async () => ({}), createClient: peer.createClient, interactiveInput: false });
  t.after(() => driver.close());
  let calls = 0;
  await run(driver, { requestInput: async () => { calls++; return { action: "decline" }; } });
  assert.deepEqual(answer, { answers: {} });
  assert.equal(calls, 0);
  assert.equal(driver.capabilities.interactiveInput, false);
});

test("a session with a saved thread resumes it instead of starting a new one", async () => {
  const peer = fakePeer();
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  await driver.run({ session: { ...session, providerRef: "thread-1", options: { sandbox: "danger-full-access", approvalPolicy: "untrusted", model: "chosen", effort: "high" } },
    turn: { id: "local", prompt: "go on" }, signal: new AbortController().signal, emitText: async () => {} });
  const resume = peer.requests.find(request => request.method === "thread/resume");
  assert.equal(resume.params.threadId, "thread-1");
  assert.equal(resume.params.sandbox, "danger-full-access");
  assert.equal(resume.params.approvalPolicy, "untrusted");
  assert.equal(resume.params.model, "chosen");
  assert.equal(peer.requests.some(request => request.method === "thread/start"), false);
  assert.equal(peer.requests.find(request => request.method === "turn/start").params.effort, "high");
  assert.equal(resume.params.config.model_reasoning_effort, "high");
  await driver.close();
});

test("the host's per-connection config reaches the thread but not the process", async () => {
  const peer = fakePeer();
  let launched;
  const driver = createCodexDriver({ launch: async () => ({ executable: "C:\\codex.exe", env: { A: "1" }, threadConfig: { "mcp_servers.coding-tools": { url: "http://127.0.0.1:1/mcp", http_headers: { Authorization: "Bearer t" } } } }),
    createClient: options => { launched = options; return peer.createClient(options); } });
  await driver.run({ session: { ...session, options: { contextWindow: 200000 } }, turn: { id: "local", prompt: "hi" }, signal: new AbortController().signal, emitText: async () => {} });
  const start = peer.requests.find(request => request.method === "thread/start");
  assert.equal(start.params.config["mcp_servers.coding-tools"].http_headers.Authorization, "Bearer t");
  assert.equal(start.params.config.model_context_window, 200000);
  assert.equal("threadConfig" in launched, false);
  assert.equal(launched.executable, "C:\\codex.exe");
  await driver.close();
});

test("tool items stream into the timeline in order with their outcome", async () => {
  const peer = fakePeer({ onTurn(id, p) {
    p.emit("item/started", { turnId: id, item: { type: "commandExecution", id: "call 1", command: "dir", cwd: "C:\\work", status: "inProgress" } });
    p.emit("item/completed", { turnId: id, item: { type: "commandExecution", id: "call 1", command: "dir", cwd: "C:\\work", status: "completed", exitCode: 0, aggregatedOutput: "listing" } });
    p.emit("item/completed", { turnId: id, item: { type: "agentMessage", id: "msg-1", text: "Done without deltas" } });
    p.emit("item/completed", { turnId: id, item: { type: "userMessage", id: "user-1", content: [] } });
    p.complete(id);
  } });
  const items = [], text = [];
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  await run(driver, { emitItem: async item => items.push(item), emitText: async (value, segment) => text.push([segment, value]) });
  assert.deepEqual(items.map(item => [item.key, item.state, item.detail.exitCode ?? null]), [["call_1", "running", null], ["call_1", "completed", 0]]);
  assert.equal(items[1].detail.output, "listing");
  assert.deepEqual(text, [["msg-1", "Done without deltas"]]);
  await driver.close();
});

test("approval requests wait for the host's decision and are scoped to the active turn", async () => {
  let asked, answered;
  const peer = fakePeer({ onTurn(id, p) {
    answered = p.ask("item/commandExecution/requestApproval", { turnId: id, itemId: "call-1", command: "rm -rf build", cwd: "C:\\work" })
      .then(reply => { p.complete(id); return reply; });
  } });
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  const running = run(driver, { requestApproval: request => new Promise(resolve => { asked = { request, resolve }; }) });
  while (!asked) await new Promise(resolve => setImmediate(resolve));
  assert.equal(asked.request.kind, "command");
  assert.equal(asked.request.requestId, "call-1");
  assert.equal(asked.request.title, "rm -rf build");
  await assert.rejects(Promise.resolve().then(() => peer.ask("item/commandExecution/requestApproval", { threadId: "other", turnId: "turn-1", itemId: "x" })), { code: "REQUEST_SCOPE" });
  asked.resolve({ decision: "decline" });
  assert.deepEqual(await answered, { decision: "decline" });
  await running;
  await driver.close();
});

test("unknown decisions fail closed and declined permissions grant nothing", async () => {
  const replies = [];
  const peer = fakePeer({ onTurn(id, p) {
    Promise.all([
      p.ask("item/fileChange/requestApproval", { turnId: id, itemId: "edit-1", reason: "write" }),
      p.ask("item/permissions/requestApproval", { turnId: id, itemId: "perm-1", permissions: { network: { enabled: true }, fileSystem: null } }),
    ]).then(values => { replies.push(...values); p.complete(id); });
  } });
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  await run(driver, { requestApproval: async request => ({ decision: request.kind === "fileChange" ? "yes please" : "decline" }) });
  assert.deepEqual(replies, [{ decision: "cancel" }, { permissions: {}, scope: "turn" }]);
  await assert.rejects(Promise.resolve().then(() => peer.ask("item/tool/requestUserInput", { turnId: "turn-1", itemId: "q" })), { code: "REQUEST_SCOPE" });
  await driver.close();
});

test("Codex questions return exact option labels and free text only to the asking request", async t => {
  let turnId;
  const peer = fakePeer({ onTurn(id) { turnId = id; } });
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  t.after(() => driver.close());
  const questions = [
    { id: "style", header: "Style", question: "Which style?", options: [{ label: "Compact (Recommended)", description: "Minimal" }] },
    { id: "custom:mode", header: "Mode", question: "Which mode?", isOther: true, options: [{ label: "Default", description: "Standard" }] },
    { id: "__proto__", header: "Note", question: "Anything else?", options: null },
  ];
  let asked;
  const running = run(driver, { requestInput: request => new Promise(resolve => { asked = { request, resolve }; }) });
  while (!turnId) await new Promise(resolve => setImmediate(resolve));
  const ask = (itemId, fields, rpcId) => peer.ask("item/tool/requestUserInput", { turnId, itemId, questions: fields }, rpcId);
  const pending = ask("item-1", questions, 42);
  assert.deepEqual(asked.request.fields.map(field => [field.key, field.type, field.options[0]?.value, field.customKey]), [
    ["q1", "choice", "Compact (Recommended)", undefined], ["q2", "choice", "Default", "q2_custom"], ["q3", "text", undefined, undefined],
  ]);
  assert.deepEqual(await ask("item-1", questions, 43), { answers: {} });
  assert.deepEqual(await ask("item-secret", [{ ...questions[0], isSecret: true }], 44), { answers: {} });
  assert.deepEqual(await ask("item-duplicate", [questions[0], questions[0]], 45), { answers: {} });
  await assert.rejects(peer.ask("item/tool/requestUserInput", { turnId: "old-turn", itemId: "old", questions }, 46), { code: "REQUEST_SCOPE" });
  asked.resolve({ action: "accept", content: { q1: "Compact (Recommended)", q2: "Default", q2_custom: "Manual", q3: "保留" } });
  assert.deepEqual(await pending, { answers: { style: { answers: ["Compact (Recommended)"] },
    "custom:mode": { answers: ["Manual"] }, ["__proto__"]: { answers: ["保留"] } } });

  const dismissed = ask("item-2", questions, 47);
  asked.resolve({ action: "decline" });
  assert.deepEqual(await dismissed, { answers: {} });
  const withdrawn = ask("item-3", questions, 48);
  peer.emit("serverRequest/resolved", { requestId: 47 });
  await Promise.resolve();
  assert.equal(asked.request.signal.aborted, false);
  peer.emit("serverRequest/resolved", { requestId: 48 });
  await Promise.resolve();
  assert.equal(asked.request.signal.aborted, true);
  asked.resolve({ action: "accept", content: { q3: "too late" } });
  assert.deepEqual(await withdrawn, { answers: {} });
  peer.complete(turnId);
  await running;
});

test("failed native turns fail the caller and show the harness's error", async () => {
  const peer = fakePeer({ onTurn: (id, p) => p.complete(id, "failed", { message: "HTTP 500 from provider" }) });
  const items = [];
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  await assert.rejects(run(driver, { emitItem: async item => items.push(item) }), { code: "HARNESS_TURN_FAILED" });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "notice");
  assert.equal(items[0].text, "HTTP 500 from provider");
  await driver.close();
});

test("cancelling interrupts the turn and keeps the thread for the next one", async () => {
  let started, hold = true;
  const peer = fakePeer({ onTurn: (id, p) => { started = id; if (!hold) p.complete(id); } });
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  const controller = new AbortController();
  const running = run(driver, { signal: controller.signal });
  while (!started) await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(running, { code: "TURN_CANCELLED" });
  assert.equal(peer.requests.find(request => request.method === "turn/interrupt").params.turnId, started);
  assert.equal(peer.closed, 0, "an interrupt does not end the harness process");
  hold = false;
  await run(driver);
  assert.equal(peer.requests.filter(request => request.method === "thread/start").length, 1);
  await driver.close();
});

test("a turn that ignores the interrupt loses its process after the wait", async () => {
  let started;
  const peer = fakePeer({ onTurn: id => { started = id; } });
  const client = options => {
    const real = peer.createClient(options);
    return { ...real, request: (method, params) => method === "turn/interrupt" ? Promise.resolve({}) : real.request(method, params) };
  };
  const driver = createCodexDriver({ launch: async () => ({}), createClient: client, interruptWaitMs: 20 });
  const controller = new AbortController();
  const running = run(driver, { signal: controller.signal });
  while (!started) await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(running, { code: "TURN_CANCELLED" });
  assert.equal(peer.closed, 1);
  await driver.close();
});

test("steering goes to the running turn with its expected turn ID", async () => {
  let started;
  const peer = fakePeer({ onTurn: id => { started = id; } });
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  const running = run(driver, { id: "local-steer" });
  while (!started) await new Promise(resolve => setImmediate(resolve));
  await driver.steer({ sessionId: session.id, turnId: "local-steer", prompt: "also check tests", clientMessageId: "steer-1" });
  const steer = peer.requests.find(request => request.method === "turn/steer");
  assert.equal(steer.params.expectedTurnId, started);
  assert.equal(steer.params.input[0].text, "also check tests");
  await assert.rejects(driver.steer({ sessionId: session.id, turnId: "other", prompt: "x" }), { code: "TURN_NOT_RUNNING" });
  peer.complete(started);
  await running;
  await driver.close();
});

test("output failure retires the connection; the next turn resumes the saved thread", async () => {
  const peer = fakePeer({ onTurn(id, p) { p.emit("item/agentMessage/delta", { turnId: id, itemId: "m", delta: "x" }); p.complete(id); } });
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  await assert.rejects(run(driver, { emitText: async () => { throw new Error("storage unavailable"); } }), error => error.message === "storage unavailable" && error.uncertain === true);
  assert.equal(peer.closed, 1);
  await driver.run({ session: { ...session, providerRef: "thread-1" }, turn: { id: "local-2", prompt: "next" }, signal: new AbortController().signal, emitText: async () => {} });
  assert.equal(peer.requests.filter(request => request.method === "thread/resume").length, 1);
  await driver.close();
});

test("an invalid turn acknowledgement is uncertain and retires the connection", async () => {
  const peer = fakePeer({ ack: () => ({ turn: {} }), onTurn: () => {} });
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  await assert.rejects(run(driver), { code: "INVALID_PROTOCOL", uncertain: true });
  assert.equal(peer.closed, 1);
  assert.equal(peer.requests.filter(request => request.method === "turn/start").length, 1);
  await driver.close();
});

test("Codex deltas reach the engine before earlier writes finish", async () => {
  let started;
  const peer = fakePeer({ onTurn: id => { started = id; } });
  const driver = createCodexDriver({ launch: async () => ({}), createClient: options => peer.createClient(options) });
  const writes = [];
  let finished = false;
  const running = run(driver, { emitText: text => new Promise(resolve => writes.push({ text, resolve })) }).then(() => { finished = true; });
  while (!started) await new Promise(resolve => setImmediate(resolve));
  for (const delta of ["first", "second", "third"]) peer.emit("item/agentMessage/delta", { turnId: started, itemId: "m", delta });
  peer.complete(started);
  assert.deepEqual(writes.map(write => write.text), ["first", "second", "third"]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  for (const write of writes) write.resolve();
  await running;
  assert.equal(finished, true);
  await driver.close();
});

test("item mapping keeps a bounded summary and drops what it does not know", () => {
  const edit = itemRecord({ type: "fileChange", id: "e1", status: "completed", changes: [{ path: "a.txt", kind: { type: "add" }, diff: "+x" }] }, true);
  assert.deepEqual([edit.kind, edit.state, edit.text, edit.detail.changes[0].kind], ["tool", "completed", "a.txt", "add"]);
  const long = itemRecord({ type: "commandExecution", id: "c", command: "x", status: "completed", aggregatedOutput: "y".repeat(50000) }, true);
  assert.ok(long.detail.output.length < 13000);
  assert.equal(itemRecord({ type: "reasoning", id: "r", summary: [] }, true), null);
  assert.equal(itemRecord({ type: "somethingNew", id: "n" }, true), null);
  assert.equal(itemRecord({ type: "reasoning", id: "r", summary: ["thinking"] }, true).kind, "reasoning");
});
