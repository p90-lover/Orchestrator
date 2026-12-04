"use strict";

const { createHash } = require("node:crypto");
const { createJsonLineClient } = require("./json-line-client.cjs");
const failure = (code, message) => Object.assign(new Error(message), { code });

const SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const APPROVAL_POLICIES = new Set(["untrusted", "on-request", "never"]);
const STATES = { inProgress: "running", completed: "completed", failed: "failed", declined: "declined", interrupted: "failed" };
// Notifications this driver never reads. Opting out keeps raw model traffic and
// per-token reasoning off the pipe instead of parsing and discarding it.
const QUIET = ["rawResponseItem/completed", "rawResponse/completed", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded", "item/commandExecution/outputDelta", "item/fileChange/outputDelta", "command/exec/outputDelta",
  "process/outputDelta", "thread/realtime/transcript/delta", "thread/realtime/outputAudio/delta"];
const INTERRUPT_WAIT_MS = 10000;
// How long a new `codex app-server` may take to answer `initialize` and to open its thread. Measured
// 2026-12-03 with Codex 0.173 on the app's data disk: 2.6 s warm, 13.7-27.6 s cold, and over 30 s
// while the app itself was starting, which the old 30 s limit (meant for requests to a running
// Codex) turned into a failed first message, "Harness execution failed" after 37 s.
const START_TIMEOUT_MS = 180000;

// Codex IDs become storage keys; anything outside the key alphabet is replaced
// rather than failing the turn.
const safeKey = value => String(value ?? "").replace(/[^\w.:-]/g, "_").slice(0, 200);
function clip(value, max = 8000) {
  if (typeof value !== "string") return "";
  return value.length > max ? `${value.slice(0, max)}\n… (${value.length - max} more characters)` : value;
}
function clipJson(value, max = 8000) {
  if (value === undefined || value === null) return null;
  let body;
  try { body = JSON.stringify(value); } catch { return null; }
  return body.length > max ? clip(body, max) : value;
}
// Splits text into pieces under the engine's per-delta limit without breaking
// a surrogate pair.
function pieces(text, maxBytes = 8000) {
  if (Buffer.byteLength(text) <= maxBytes) return [text];
  const out = [];
  let current = "", bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > maxBytes) { out.push(current); current = ""; bytes = 0; }
    current += char; bytes += size;
  }
  if (current) out.push(current);
  return out;
}

// Maps a Codex thread item onto the engine's timeline item. Agent messages are
// streamed as text and user messages are recorded by the host, so neither is an
// item here. Unknown item types are left out rather than guessed at.
function itemRecord(item, completed) {
  if (!item || typeof item.id !== "string" || !item.id) return null;
  const state = STATES[item.status] ?? (completed ? "completed" : "running");
  switch (item.type) {
    case "commandExecution":
      return { key: safeKey(item.id), kind: "tool", state, text: clip(item.command ?? "", 2000), detail: { tool: "shell", command: clip(item.command ?? "", 4000),
        cwd: item.cwd ?? null, exitCode: item.exitCode ?? null, durationMs: item.durationMs ?? null, output: clip(item.aggregatedOutput ?? "", 12000) } };
    case "fileChange": {
      const changes = (item.changes ?? []).slice(0, 50).map(change => ({ path: change.path, kind: change.kind?.type ?? "update", diff: clip(change.diff ?? "", 4000) }));
      return { key: safeKey(item.id), kind: "tool", state, text: changes.map(change => change.path).join(", ").slice(0, 2000) || "File changes", detail: { tool: "edit", changes } };
    }
    case "mcpToolCall":
      return { key: safeKey(item.id), kind: "tool", state, text: `${item.server}.${item.tool}`.slice(0, 400), detail: { tool: "mcp", server: item.server, name: item.tool,
        arguments: clipJson(item.arguments, 4000), result: clipJson(item.result?.content, 8000), error: item.error?.message ?? null, durationMs: item.durationMs ?? null } };
    case "dynamicToolCall":
      return { key: safeKey(item.id), kind: "tool", state, text: String(item.tool ?? "tool").slice(0, 400), detail: { tool: "dynamic", name: item.tool,
        arguments: clipJson(item.arguments, 4000), result: clipJson(item.contentItems, 8000), durationMs: item.durationMs ?? null } };
    case "webSearch":
      return { key: safeKey(item.id), kind: "tool", state: completed ? "completed" : "running", text: clip(item.query ?? "Web search", 1000), detail: { tool: "web_search", query: item.query ?? "" } };
    case "imageView":
      return { key: safeKey(item.id), kind: "tool", state: completed ? "completed" : "running", text: String(item.path ?? "").slice(0, 1000), detail: { tool: "view_image", path: item.path ?? "" } };
    case "collabAgentToolCall":
      return { key: safeKey(item.id), kind: "tool", state, text: clip(item.prompt ?? String(item.tool ?? "agent"), 2000), detail: { tool: "agent", action: item.tool, model: item.model ?? null } };
    case "reasoning": {
      const summary = (item.summary ?? []).join("\n\n").trim();
      return completed && summary ? { key: safeKey(item.id), kind: "reasoning", state: "info", text: clip(summary, 16000), detail: {} } : null;
    }
    case "plan":
      return completed && item.text ? { key: safeKey(item.id), kind: "plan", state: "info", text: clip(item.text, 16000), detail: {} } : null;
    case "contextCompaction":
      return { key: safeKey(item.id), kind: "notice", state: "info", text: "Context compacted", detail: { notice: "compaction" } };
    default:
      return null;
  }
}

function decisionFor(method, answer) {
  const decision = answer?.decision;
  if (method === "item/permissions/requestApproval") return decision;
  return ["accept", "acceptForSession", "decline", "cancel"].includes(decision) ? decision : "cancel";
}

function inputQuestions(questions) {
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > 8) return null;
  const bounded = (value, max) => typeof value === "string" && Buffer.byteLength(value) <= max;
  const ids = new Set();
  const forms = [];
  for (const question of questions) {
    if (!bounded(question?.id, 256) || !question.id.trim() || ids.has(question.id) ||
      (question.isSecret !== undefined && question.isSecret !== false) ||
      !bounded(question.header, 200) || !bounded(question.question, 2000) || !question.question.trim()) return null;
    ids.add(question.id);
    const options = question.options ?? [];
    if (!Array.isArray(options) || options.length > 16) return null;
    const choices = [];
    const labels = new Set();
    for (const option of options) {
      if (!bounded(option?.label, 200) || !option.label.trim() || labels.has(option.label) || !bounded(option.description, 500)) return null;
      labels.add(option.label);
      choices.push({ value: option.label, label: option.label, description: option.description });
    }
    const key = `q${forms.length + 1}`;
    forms.push({ id: question.id, field: { key, type: choices.length ? "choice" : "text", title: question.header,
      description: question.question, options: choices, ...(choices.length && question.isOther === true ? { customKey: `${key}_custom` } : {}) } });
  }
  return Buffer.byteLength(JSON.stringify(forms)) <= 24000 ? forms : null;
}

function createCodexDriver({ launch, model, createClient = createJsonLineClient, interruptWaitMs = INTERRUPT_WAIT_MS, startTimeoutMs = START_TIMEOUT_MS } = {}) {
  if (typeof launch !== "function") throw failure("INVALID_DRIVER", "A host-owned launch resolver is required");
  const connections = new Map();
  let closed = false;

  function writeText(turn, delta, segment) {
    if (turn.outputFailed) return;
    for (const piece of pieces(delta)) {
      let write;
      try { write = Promise.resolve(turn.emitText(piece, segment)); }
      catch (error) { write = Promise.reject(error); }
      turn.writes = Promise.all([turn.writes, write]).then(() => undefined);
    }
    turn.writes.catch(error => { turn.outputFailed = true; turn.reject(error); });
  }
  function writeItem(turn, record) {
    if (!record || turn.outputFailed) return;
    let write;
    try { write = Promise.resolve(turn.emitItem(record)); }
    catch (error) { write = Promise.reject(error); }
    turn.writes = Promise.all([turn.writes, write]).then(() => undefined);
    turn.writes.catch(error => { turn.outputFailed = true; turn.reject(error); });
  }
  // `hostConfig` is what the host's launch resolver supplies for this connection
  // only (tool servers with their credentials, say). It is sent as Codex config
  // overrides and never stored with the session.
  function threadSettings(session, hostConfig) {
    const options = session.options ?? {};
    const sandbox = SANDBOXES.has(options.sandbox) ? options.sandbox : "workspace-write";
    const approvalPolicy = APPROVAL_POLICIES.has(options.approvalPolicy) ? options.approvalPolicy : "on-request";
    const chosen = typeof options.model === "string" && options.model ? options.model : model;
    const config = {
      ...(typeof options.effort === "string" && options.effort ? { model_reasoning_effort: options.effort } : {}),
      ...(Number.isSafeInteger(options.contextWindow) && options.contextWindow > 0 ? { model_context_window: options.contextWindow } : {}),
      ...(hostConfig && typeof hostConfig === "object" && !Array.isArray(hostConfig) ? hostConfig : {}),
    };
    return { cwd: session.root, sandbox, approvalPolicy, ...(chosen ? { model: chosen } : {}),
      ...(Object.keys(config).length ? { config } : {}),
      ...(options.developerInstructions ? { developerInstructions: String(options.developerInstructions).slice(0, 16000) } : {}) };
  }
  function handleNotification(state, method, params) {
    const turn = state.turn;
    if (!turn || params.threadId !== state.threadId) return;
    if (method === "serverRequest/resolved") {
      // The transport queues request handlers; a withdrawal may be in the same stdout chunk.
      queueMicrotask(() => turn.inputRequests.get(params.requestId)?.abort());
      return;
    }
    const providerId = params.turnId ?? params.turn?.id;
    if (!turn.providerId) {
      if (turn.early.length >= 256) throw failure("PROTOCOL_LIMIT", "Too many early turn events");
      turn.early.push([method, params]);
      return;
    }
    if (providerId !== turn.providerId) return;
    if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
      turn.streamed.add(params.itemId);
      writeText(turn, params.delta, safeKey(params.itemId));
    } else if (method === "item/started" || method === "item/completed") {
      const item = params.item;
      // A message that arrived without deltas (a replayed or buffered one) is
      // still shown, once, from its completed text.
      if (method === "item/completed" && item?.type === "agentMessage" && !turn.streamed.has(item.id) && typeof item.text === "string" && item.text) {
        turn.streamed.add(item.id);
        writeText(turn, item.text, safeKey(item.id));
      } else writeItem(turn, itemRecord(item, method === "item/completed"));
    } else if (method === "error" && params.error?.message && !params.willRetry) {
      writeItem(turn, { key: `error-${turn.localId}-${++turn.notices}`, kind: "notice", state: "failed", text: clip(params.error.message, 2000),
        detail: { notice: "error", details: clip(params.error.additionalDetails ?? "", 2000) } });
    } else if (method === "turn/completed") {
      const status = params.turn?.status;
      if (status === "failed" && params.turn?.error?.message) {
        writeItem(turn, { key: `error-${turn.localId}-${++turn.notices}`, kind: "notice", state: "failed", text: clip(params.turn.error.message, 2000), detail: { notice: "error" } });
      }
      turn.writes.then(() => {
        if (status === "completed") turn.resolve();
        else if (status === "interrupted") turn.reject(failure("TURN_CANCELLED", "Turn was interrupted"));
        else turn.reject(failure("HARNESS_TURN_FAILED", "Harness turn did not complete"));
      }, turn.reject);
    }
  }
  async function handleRequest(state, method, params, rpcId) {
    const turn = state.turn;
    if (!turn?.providerId || params.threadId !== state.threadId || params.turnId !== turn.providerId) throw failure("REQUEST_SCOPE", "Harness request does not belong to the active turn");
    if (method === "item/tool/requestUserInput") {
      const forms = inputQuestions(params.questions);
      if (!forms || typeof params.itemId !== "string" || !params.itemId || params.itemId.length > 1024 || turn.interrupted) return { answers: {} };
      const requestId = `input-${createHash("sha256").update(JSON.stringify([turn.localId, params.itemId])).digest("hex")}`;
      if (turn.seenInputs.has(requestId) || turn.seenInputs.size >= 32 || turn.inputRequests.has(rpcId)) return { answers: {} };
      turn.seenInputs.add(requestId);
      const controller = new AbortController();
      turn.inputRequests.set(rpcId, controller);
      try {
        const reply = await turn.requestInput({ requestId, fields: forms.map(form => form.field), signal: controller.signal });
        if (reply?.action !== "accept" || controller.signal.aborted || state.turn !== turn || turn.interrupted) return { answers: {} };
        return { answers: Object.fromEntries(forms.flatMap(({ id, field }) => {
          const content = reply.content ?? {};
          const value = field.customKey && Object.hasOwn(content, field.customKey) ? content[field.customKey]
            : Object.hasOwn(content, field.key) ? content[field.key] : null;
          return typeof value === "string" && value ? [[id, { answers: [value] }]] : [];
        })) };
      } finally {
        turn.inputRequests.delete(rpcId);
      }
    }
    const requestId = safeKey(params.approvalId || params.itemId);
    if (!requestId) throw failure("INVALID_PROTOCOL", "Approval request has no identifier");
    if (method === "item/commandExecution/requestApproval") {
      const answer = await turn.requestApproval({ requestId, kind: "command", title: clip(params.command ?? "Run a command", 4000),
        detail: { command: clip(params.command ?? "", 4000), cwd: params.cwd ?? null, reason: clip(params.reason ?? "", 2000), itemId: params.itemId } });
      return { decision: decisionFor(method, answer) };
    }
    if (method === "item/fileChange/requestApproval") {
      const answer = await turn.requestApproval({ requestId, kind: "fileChange", title: clip(params.reason || "Apply file changes", 4000),
        detail: { reason: clip(params.reason ?? "", 2000), grantRoot: params.grantRoot ?? null, itemId: params.itemId } });
      return { decision: decisionFor(method, answer) };
    }
    if (method === "item/permissions/requestApproval") {
      const answer = await turn.requestApproval({ requestId, kind: "permissions", title: clip(params.reason || "Grant additional permissions", 4000),
        detail: { reason: clip(params.reason ?? "", 2000), permissions: clipJson(params.permissions, 4000), itemId: params.itemId } });
      const decision = decisionFor(method, answer);
      // Declining grants nothing. Accepting grants exactly what was asked.
      if (decision !== "accept" && decision !== "acceptForSession") return { permissions: {}, scope: "turn" };
      const granted = {};
      if (params.permissions?.network) granted.network = params.permissions.network;
      if (params.permissions?.fileSystem) granted.fileSystem = params.permissions.fileSystem;
      return { permissions: granted, scope: decision === "acceptForSession" ? "session" : "turn" };
    }
    throw failure("UNSUPPORTED_REQUEST", "This driver does not implement that interactive request");
  }
  // Why a connection never opened, in the person's terms (the engine shows a `readable` message as
  // the turn's error). Nothing reached the model, so the chat can send its message again.
  const STARTUP = {
    DRIVER_TIMEOUT: `Codex didn't start within ${Math.round(startTimeoutMs / 60000)} minutes, so nothing was sent. Send the message again.`,
    DRIVER_SPAWN_FAILED: "Codex couldn't start, so nothing was sent.",
    DRIVER_EXITED: "Codex closed while it was starting, so nothing was sent. Send the message again.",
    HARNESS_REQUEST_FAILED: "Codex refused to open this chat's conversation, so nothing was sent.",
  };
  function startFailure(error) {
    if (error?.readable === true || !STARTUP[error?.code]) return error;
    return Object.assign(new Error(STARTUP[error.code]), { code: error.code, readable: true });
  }
  async function connection(session) {
    if (closed) throw failure("DRIVER_CLOSED", "Native driver has closed");
    if (connections.has(session.id)) return connections.get(session.id);
    const pending = (async () => {
      const state = { client: null, threadId: null, turn: null, saved: false };
      const { threadConfig = null, ...processOptions } = (await launch(session)) ?? {};
      state.client = createClient({ ...processOptions, cwd: session.root,
        onClose(error) { if (connections.get(session.id) === pending) connections.delete(session.id); state.turn?.reject(error); },
        onRequest: (method, params, rpcId) => handleRequest(state, method, params, rpcId),
        onNotification: (method, params) => handleNotification(state, method, params),
      });
      try {
        const starting = { timeoutMs: startTimeoutMs };
        await state.client.request("initialize", { clientInfo: { name: "coding_tools_orchestrator", title: "Orchestrator", version: "0.3.0" },
          capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods: QUIET } }, starting);
        state.client.notify("initialized", {});
        const settings = threadSettings(session, threadConfig);
        // A session that already has a Codex thread resumes it; resuming loads
        // the saved conversation and never re-runs a turn.
        const response = session.providerRef
          ? await state.client.request("thread/resume", { threadId: session.providerRef, ...settings, excludeTurns: true }, starting)
          : await state.client.request("thread/start", { ...settings, ephemeral: false }, starting);
        if (typeof response?.thread?.id !== "string") throw failure("INVALID_PROTOCOL", "Harness did not return a thread ID");
        state.threadId = response.thread.id;
        // Codex writes a thread to disk with its first turn; until then there is
        // nothing to resume, so the reference is saved once a turn is accepted.
        state.saved = Boolean(session.providerRef);
        return state;
      } catch (error) { await state.client.close(); throw startFailure(error); }
    })();
    connections.set(session.id, pending);
    pending.catch(() => { if (connections.get(session.id) === pending) connections.delete(session.id); });
    return pending;
  }
  async function retire(sessionId) {
    const current = connections.get(sessionId);
    connections.delete(sessionId);
    const state = await current?.catch(() => null);
    await state?.client.close();
  }

  return Object.freeze({
    capabilities: Object.freeze({ sandbox: [...SANDBOXES], interactiveApprovals: true, interactiveInput: true, steering: true, resumeAfterRestart: true, productionReady: false }),
    async run({ session, turn: localTurn, signal, emitText, emitItem = async () => {}, requestApproval = async () => ({ decision: "decline" }),
      requestInput = async () => ({ action: "decline" }), setProviderRef }) {
      if (signal.aborted) return;
      const stopped = Promise.withResolvers();
      const stopWaiting = () => stopped.resolve();
      signal.addEventListener("abort", stopWaiting, { once: true });
      let state;
      try {
        // An unsent turn does not own the session's shared startup.
        state = await Promise.race([connection({ ...session, setProviderRef }), stopped.promise]);
      } finally {
        signal.removeEventListener("abort", stopWaiting);
      }
      if (signal.aborted) return;
      if (state.turn) throw failure("SESSION_BUSY", "Harness already has an active turn");
      let resolve, reject;
      const finished = new Promise((yes, no) => { resolve = yes; reject = no; });
      finished.catch(() => {});
      const turn = { localId: localTurn.id, providerId: null, emitText, emitItem, requestApproval, requestInput, writes: Promise.resolve(), early: [],
        streamed: new Set(), inputRequests: new Map(), seenInputs: new Set(), notices: 0, resolve, reject, interrupted: false };
      state.turn = turn;
      // Interrupting keeps the Codex thread, so the chat can go on. Only a turn
      // that does not stop in time loses its process.
      const abort = () => {
        turn.interrupted = true;
        if (!turn.providerId) { void retire(session.id); reject(failure("TURN_CANCELLED", "Turn cancelled by host")); return; }
        const timer = setTimeout(() => { void retire(session.id); reject(failure("TURN_CANCELLED", "Turn cancelled by host")); }, interruptWaitMs);
        finished.finally(() => clearTimeout(timer)).catch(() => {});
        state.client.request("turn/interrupt", { threadId: state.threadId, turnId: turn.providerId }).catch(() => { void retire(session.id); reject(failure("TURN_CANCELLED", "Turn cancelled by host")); });
      };
      signal.addEventListener("abort", abort, { once: true });
      try {
        const effort = typeof session.options?.effort === "string" && session.options.effort ? { effort: session.options.effort } : {};
        const response = await state.client.request("turn/start", { threadId: state.threadId, clientUserMessageId: localTurn.client_id ?? null,
          input: [{ type: "text", text: localTurn.prompt, text_elements: [] }], ...effort });
        if (typeof response?.turn?.id !== "string") throw failure("INVALID_PROTOCOL", "Harness did not return a turn ID");
        turn.providerId = response.turn.id;
        if (!state.saved && setProviderRef) { await setProviderRef(state.threadId); state.saved = true; }
        if (turn.interrupted) abort();
        for (const [method, params] of turn.early.splice(0)) {
          if ((params.turnId ?? params.turn?.id) === turn.providerId) handleNotification(state, method, params);
        }
        await finished;
        await turn.writes;
      } catch (error) {
        if (error?.code === "TURN_CANCELLED" || signal.aborted) throw failure("TURN_CANCELLED", "Turn cancelled by host");
        if (error?.code === "HARNESS_TURN_FAILED") throw error;
        // A failed acknowledgement or output write does not prove the provider
        // stopped. Retire this connection before accepting another turn; the
        // thread itself is resumed, never re-run, by the next connection.
        await retire(session.id).catch(() => {});
        const uncertain = error instanceof Error ? error : failure("DRIVER_UNCERTAIN", "Harness delivery outcome is uncertain");
        uncertain.uncertain = true;
        throw uncertain;
      } finally {
        signal.removeEventListener("abort", abort);
        if (state.turn === turn) state.turn = null;
        for (const request of turn.inputRequests.values()) request.abort();
      }
    },
    async steer({ sessionId, turnId, prompt, clientMessageId }) {
      const state = await connections.get(sessionId);
      if (!state || state.turn?.localId !== turnId || !state.turn.providerId) throw failure("TURN_NOT_RUNNING", "Turn no longer accepts input");
      const response = await state.client.request("turn/steer", { threadId: state.threadId, expectedTurnId: state.turn.providerId,
        clientUserMessageId: clientMessageId ?? null, input: [{ type: "text", text: prompt, text_elements: [] }] });
      if (response?.turnId && response.turnId !== state.turn?.providerId) throw failure("INVALID_PROTOCOL", "Harness steered a different turn");
    },
    // The engine aborts the owning turn's signal before calling cancel.
    async cancel() {},
    /**
     * Starts the session's Codex and opens its thread now, before its first turn needs them: the
     * host calls this when a chat is about to be used (a new chat opened, typing in one), so the
     * message does not wait for `codex app-server` to start. The turn reuses this connection.
     */
    async prepare({ session }) {
      if (closed) throw failure("DRIVER_CLOSED", "Native driver has closed");
      await connection(session);
    },
    async release({ sessionId }) { await retire(sessionId); },
    async close() {
      closed = true;
      const current = await Promise.allSettled(connections.values());
      await Promise.allSettled(current.filter(item => item.status === "fulfilled").map(item => item.value.client.close()));
      connections.clear();
    },
  });
}

module.exports = { createCodexDriver, itemRecord };
