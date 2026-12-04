"use strict";

const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { openNativeStore } = require("./native-store.cjs");
const { createTurnOutput } = require("./turn-output.cjs");

const failure = (code, message) => Object.assign(new Error(message), { code });
const DECISIONS = new Set(["accept", "acceptForSession", "decline", "cancel"]);
const STORE_BACKOFF_MS = 25;
// What a failed turn says. A driver or host marks an error `readable` when its message is written
// for the person ("Codex didn't start within 3 minutes", "CPA isn't running"); anything else keeps
// the generic line, since protocol messages ("Harness request outcome is unknown") say nothing useful.
function failureText(error) {
  return error?.readable === true && typeof error.message === "string" && error.message ? error.message.slice(0, 500) : "Harness execution failed";
}

const INPUT_ACTIONS = new Set(["accept", "decline", "cancel"]);

function validatedInput(fields, content = {}) {
  if (!content || typeof content !== "object" || Array.isArray(content)) throw failure("INVALID_INPUT", "A question answer must be a form object");
  const allowed = new Map();
  for (const field of fields) {
    allowed.set(field.key, field.type === "choice" ? new Set(field.options.map(option => option.value)) : null);
    if (field.customKey) allowed.set(field.customKey, null);
  }
  let bytes = 0;
  const pairs = Object.entries(content);
  for (const [key, value] of pairs) {
    if (!allowed.has(key) || typeof value !== "string" || !value.trim() || (allowed.get(key) && !allowed.get(key).has(value))) {
      throw failure("INVALID_INPUT", "The answer does not match the agent's question");
    }
    const size = Buffer.byteLength(value);
    bytes += size;
    if (size > 8000 || bytes > 32000) throw failure("INVALID_INPUT", "The answer is too long");
  }
  return Object.fromEntries(pairs);
}

function publicSession(row) {
  let options = {};
  try { options = JSON.parse(row.options || "{}"); } catch {}
  return { id: row.id, workspaceId: row.workspace_id, harness: row.harness, root: row.root, name: row.name, state: row.state,
    options, providerRef: row.provider_ref || "", createdAt: row.created_at, updatedAt: row.updated_at };
}

async function createNativeEngine({ dataRoot, drivers = {}, queueCapacity = 32, maxActiveSessions = 8, flushDelayMs = 50 } = {}) {
  if (!Number.isInteger(maxActiveSessions) || maxActiveSessions < 1 || maxActiveSessions > 64) throw failure("INVALID_CAPACITY", "Invalid active session limit");
  const available = new Map(Object.entries(drivers));
  for (const [id, driver] of available) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || typeof driver?.run !== "function" || typeof driver?.cancel !== "function") throw failure("INVALID_DRIVER", "Drivers must implement run and cancel");
  }
  const store = await openNativeStore({ dataRoot });
  const active = new Map();
  const waiting = new Set();
  const jobs = new Set();
  const listeners = new Set();
  // Live approval waiters, keyed by session and request. Only the turn that
  // asked can be answered; a decision for anything else is reported stale.
  const decisions = new Map();
  let closed = false, shuttingDown = null, storeWakeup = null;

  function checkOpen() { if (closed) throw failure("ENGINE_CLOSED", "Native engine is closed"); }
  function notify(id) { for (const listener of listeners) { try { listener({ sessionId: id }); } catch {} } }
  function nextWaitingSession() {
    for (const id of waiting) if (!active.has(id)) return id;
  }
  function dispatch() {
    if (closed || storeWakeup !== null) return;
    while (active.size < maxActiveSessions && waiting.size) {
      const id = nextWaitingSession();
      if (id === undefined) break;
      waiting.delete(id);
      const slot = { controller: new AbortController(), turn: null, job: null, output: null, inputs: new Map() };
      active.set(id, slot);
      const job = runSession(id, slot).catch(() => notify(id)).finally(() => {
        if (active.get(id) === slot) active.delete(id);
        jobs.delete(job);
        dispatch();
      });
      slot.job = job;
      jobs.add(job);
    }
  }
  function schedule(id) { if (!closed) { waiting.add(id); dispatch(); } }

  // STORE_BUSY here means the bounded client rejected the request before
  // posting to the worker. Only pre-claim operations are retried; the outcome
  // of a request the worker or driver may have received is never assumed.
  async function beforeClaim(operation, id, signal) {
    try { return await store.call(operation, { id }); }
    catch (error) {
      if (error?.code !== "STORE_BUSY") throw error;
      if (closed || signal.aborted) return null;
      waiting.delete(id);
      waiting.add(id);
      storeWakeup ??= setTimeout(() => {
        storeWakeup = null;
        dispatch();
      }, STORE_BACKOFF_MS);
      return null;
    }
  }
  async function runSession(id, slot) {
    const saved = await beforeClaim("get", id, slot.controller.signal);
    if (!saved) return;
    const session = publicSession(saved);
    const driver = available.get(session.harness);
    if (!driver) return;
    while (!closed && !slot.controller.signal.aborted) {
      const accepted = await beforeClaim("claim", id, slot.controller.signal);
      if (!accepted) return;
      slot.turn = accepted;
      notify(id);
      if (closed || slot.controller.signal.aborted) {
        await store.call("settle", { id, turnId: accepted.id, state: "cancelled" });
        return;
      }
      const signal = slot.controller.signal;
      // `owned`: the turn still holds its slot. `live`: it also may produce new output. A stop
      // refuses new output at once, but text the harness produced before it is still written.
      const owned = () => !closed && active.get(id) === slot && slot.turn === accepted;
      const live = () => owned() && !signal.aborted;
      let outputFailure = null;
      const track = error => { outputFailure ??= error; throw error; };
      const output = createTurnOutput({
        delayMs: Math.min(Math.max(Number.isInteger(flushDelayMs) ? flushDelayMs : 50, 1), 100),
        async write(record) {
          if (!owned() && record.type !== "steer") throw failure("TURN_NOT_RUNNING", "Output belongs to an inactive turn");
          const turnId = accepted.id;
          let result;
          if (record.type === "text") result = await store.call("append", { id, turnId, delta: record.text, segment: record.segment });
          else if (record.type === "item") result = await store.call("item", { id, turnId, ...record.item });
          else if (record.type === "approval") result = await store.call("requestApproval", { id, turnId, ...record.request });
          else if (record.type === "steer") result = await store.call("steer", { id, turnId, prompt: record.prompt, clientMessageId: record.clientMessageId });
          else throw failure("INVALID_INPUT", "Unsupported output record");
          notify(id);
          return result;
        },
      });
      slot.output = output;
      const inactive = () => Promise.reject(failure("TURN_NOT_RUNNING", "Output belongs to an inactive turn"));
      const emitText = (delta, segment = "") => live() ? output.text(delta, segment).catch(track) : inactive();
      const emitItem = item => live() ? output.record({ type: "item", item }).catch(track) : inactive();
      // The answer promise is registered before the request is stored, so a
      // decision can never arrive before anyone is waiting for it. Storage
      // failure or a stopped turn answers "cancel": an approval is never implied.
      const requestApproval = request => {
        if (!live()) return inactive();
        const key = `${id}\0${request?.requestId}`;
        if (decisions.has(key)) return Promise.reject(failure("DUPLICATE_REQUEST", "This approval request is already waiting"));
        let finish;
        const answer = new Promise(resolve => {
          finish = value => {
            if (decisions.get(key)?.finish === finish) decisions.delete(key);
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          };
        });
        const onAbort = () => finish({ decision: "cancel" });
        decisions.set(key, { turnId: accepted.id, finish });
        signal.addEventListener("abort", onAbort, { once: true });
        output.record({ type: "approval", request }).then(entry => {
          if (entry.state !== "pending") finish({ decision: entry.detail?.decision ?? "cancel", rationale: entry.detail?.rationale ?? "" });
        }, error => { outputFailure ??= error; finish({ decision: "cancel" }); });
        return answer;
      };
      async function requestInput({ requestId, fields, signal: requestSignal }) {
        if (!live() || requestSignal?.aborted) return { action: "cancel" };
        if (slot.inputs.has(requestId) || slot.inputs.size >= 8) throw failure("INPUT_LIMIT", "This turn cannot accept another question");
        const result = Promise.withResolvers();
        const input = { requestId, turnId: accepted.id, fields, createdAt: new Date().toISOString() };
        const waiter = { input, visible: false, settle(value) {
          if (slot.inputs.get(requestId) !== waiter) return false;
          slot.inputs.delete(requestId);
          result.resolve(value);
          if (waiter.visible) notify(id);
          return true;
        } };
        const cancel = () => waiter.settle(null);
        slot.inputs.set(requestId, waiter);
        signal.addEventListener("abort", cancel, { once: true });
        requestSignal?.addEventListener("abort", cancel, { once: true });
        try {
          await output.flush();
          if (slot.inputs.get(requestId) === waiter) {
            waiter.visible = true;
            notify(id);
          }
          const reply = await result.promise;
          if (!reply || !live() || requestSignal?.aborted) return { action: "cancel" };
          // The summary is durable, but the person's answer only goes to the live harness request.
          await emitItem({ key: requestId, kind: "notice", state: "info", text: fields.map(field => field.description || field.title).join(" · "),
            detail: { notice: "user_input", requestId, action: reply.action } });
          return live() && !requestSignal?.aborted ? reply : { action: "cancel" };
        } finally {
          cancel();
          signal.removeEventListener("abort", cancel);
          requestSignal?.removeEventListener("abort", cancel);
        }
      }
      const setProviderRef = async ref => {
        const updated = await store.call("setProviderRef", { id, ref });
        session.providerRef = updated.provider_ref;
      };
      try {
        await driver.run({ session: { ...session, options: { ...session.options } }, turn: { ...accepted }, signal, emitText, emitItem, requestApproval, requestInput, setProviderRef });
        await output.flush();
        if (outputFailure) throw outputFailure;
        await store.call("settle", { id, turnId: accepted.id, state: signal.aborted ? "cancelled" : "completed" });
      } catch (error) {
        if (signal.aborted) {
          await output.flush().catch(() => {});
          await output.dispose();
          await store.call("settle", { id, turnId: accepted.id, state: "cancelled" });
        } else {
          await output.dispose();
          const isAmbiguous = Boolean(
            error?.uncertain ||
            error?.code === "UNCERTAIN" ||
            error?.code === "DRIVER_UNCERTAIN" ||
            error?.code === "TRANSPORT_ERROR" ||
            error?.ambiguous
          );
          if (isAmbiguous) {
            await store.call("settle", {
              id,
              turnId: accepted.id,
              state: "unknown",
              error: "Driver outcome is uncertain",
            });
          } else {
            await store.call("settle", {
              id,
              turnId: accepted.id,
              state: "failed",
              error: outputFailure ? "Native output could not be persisted" : failureText(error),
            });
          }
        }
      } finally {
        for (const waiter of decisions.values()) if (waiter.turnId === accepted.id) waiter.finish({ decision: "cancel" });
        for (const waiter of slot.inputs.values()) waiter.settle(null);
        slot.turn = null; slot.output = null; notify(id);
      }
      // Yield only after the turn settles. Move this session behind runnable peers;
      // the next claim still checks the durable FIFO and refuses unresolved work.
      if (!closed && !signal.aborted && nextWaitingSession() !== undefined) {
        waiting.delete(id);
        waiting.add(id);
        return;
      }
    }
  }
  async function driverFor(id) {
    const session = publicSession(await store.call("get", { id }));
    const driver = available.get(session.harness);
    if (!driver) throw failure("DRIVER_UNAVAILABLE", "Requested native driver is unavailable");
    return { session, driver };
  }

  const engine = {
    capabilities() {
      return { engine: "orchestrator-native", schemaVersion: 2, productionReady: false,
        supported: ["sessions", "durable-turns", "deduplication", "queued-send", "text-output", "timeline-items", "tool-approvals",
          "steering", "event-pages", "explicit-recovery", "cancellation", "thread-resume", "input-questions"],
        missing: ["live-harness-parity", "compaction", "session-tool-leases", "offline-AO-import", "Coding-Tools-cutover"],
        drivers: [...available.keys()] };
    },
    async createSession({ workspaceId, harness, root, name = "", options = {} }) {
      checkOpen();
      if (!available.has(harness)) throw failure("DRIVER_UNAVAILABLE", "Requested native driver is unavailable");
      if (typeof root !== "string" || !path.isAbsolute(root)) throw failure("INVALID_ROOT", "Workspace root must be absolute");
      return publicSession(await store.call("create", { id: randomUUID(), workspaceId, harness, root, name, options }));
    },
    async session(id) { checkOpen(); return publicSession(await store.call("get", { id })); },
    async send(id, prompt, clientMessageId) {
      checkOpen();
      const accepted = await store.call("enqueue", { id, prompt, clientMessageId, capacity: queueCapacity });
      if (accepted.state === "queued") schedule(id);
      return { turnId: accepted.id, state: accepted.state, duplicate: accepted.duplicate === true };
    },
    // Adds input to the running turn. The text goes into the turn's own output
    // lane, so it lands in the timeline after everything said before it.
    async steer(id, turnId, prompt, clientMessageId) {
      checkOpen();
      const { driver } = await driverFor(id);
      if (typeof driver.steer !== "function") throw failure("UNSUPPORTED", "This harness cannot take input during a turn");
      const slot = active.get(id);
      if (slot?.turn?.id !== turnId || !slot.output) throw failure("TURN_NOT_RUNNING", "Turn no longer accepts input");
      const recorded = await slot.output.record({ type: "steer", prompt, clientMessageId }, { soft: true });
      if (recorded.duplicate) return { turnId, steered: true, duplicate: true };
      try { await driver.steer({ sessionId: id, turnId, prompt, clientMessageId }); }
      catch (error) {
        // Keep the text visible, but never as if the agent received it.
        await store.call("markUndelivered", { id, key: recorded.key }).catch(() => {});
        notify(id);
        throw error;
      }
      notify(id);
      return { turnId, steered: true, duplicate: false };
    },
    async observe(id, turnId = null) {
      checkOpen();
      const value = await store.call("observe", { id, turnId });
      const selected = value.turn;
      const slot = active.get(id);
      const inputRequests = slot && !slot.controller.signal.aborted && (!turnId || turnId === slot.turn?.id)
        ? [...slot.inputs.values()].filter(waiter => waiter.visible).map(waiter => structuredClone(waiter.input)) : [];
      return { sessionId: id, status: value.session.state, turnId: selected?.id ?? null, turnState: selected?.state ?? null,
        answer: selected?.answer ?? "", error: selected?.error || null, needsInput: value.pendingApprovals > 0 || inputRequests.length > 0,
        pendingApprovals: value.pendingApprovals, inputRequests, recoveryRequired: value.session.state === "unknown", productionReady: false };
    },
    resolveInput(id, requestId, { action, content } = {}) {
      checkOpen();
      if (!INPUT_ACTIONS.has(action)) throw failure("INVALID_INPUT", "Answer, decline or cancel the question");
      const slot = active.get(id);
      const waiter = slot?.inputs.get(requestId);
      if (!waiter?.visible || slot.controller.signal.aborted) return { stale: true };
      const reply = action === "accept" ? { action, content: validatedInput(waiter.input.fields, content) } : { action };
      return { stale: !waiter.settle(reply) };
    },
    timeline(id, options = {}) { checkOpen(); return store.call("timeline", { ...options, id }); },
    pendingApprovals(id) { checkOpen(); return store.call("pendingApprovals", { id }); },
    async resolveApproval(id, requestId, { decision, rationale = "" } = {}) {
      checkOpen();
      if (!DECISIONS.has(decision)) throw failure("INVALID_INPUT", "Unsupported approval decision");
      const result = await store.call("resolveApproval", { id, requestId, decision, rationale });
      const waiter = decisions.get(`${id}\0${requestId}`);
      const delivered = !result.stale && Boolean(waiter);
      if (delivered) waiter.finish({ decision, rationale });
      notify(id);
      return { requestId, state: result.state, stale: result.stale === true, delivered };
    },
    async recover(id, turnId = null) {
      checkOpen();
      const value = await engine.observe(id, turnId);
      if (value.status === "unknown" || value.recoveryRequired) {
        return { ...value, replayed: false, recovery: "unresolved" };
      }
      schedule(id);
      const isQueued = value.turnState === "queued";
      return { ...value, replayed: false, recovery: isQueued ? "scheduled" : "observed" };
    },
    async cancel(id, turnId) {
      checkOpen();
      if (typeof turnId !== "string" || !turnId) throw failure("INVALID_ID", "Choose the exact turn to cancel");
      // Check ownership before signalling anything; a stale UI must not stop a
      // different turn merely because the same session now has new work.
      const { session, turn } = await store.call("observe", { id, turnId });
      const slot = active.get(id);
      if (slot?.turn?.id === turn.id) {
        slot.controller.abort();
        await available.get(session.harness).cancel({ sessionId: id, turnId });
        await slot.job;
      }
      const result = await store.call("settle", { id, turnId, state: "cancelled" });
      schedule(id);
      notify(id);
      return { turnId: result.id, state: result.state };
    },
    // Ends a chat: queued and unresolved turns are cancelled first so nothing
    // starts while the running turn is being stopped.
    async closeSession(id) {
      checkOpen();
      const { driver } = await driverFor(id);
      waiting.delete(id);
      const cancelled = await store.call("cancelPending", { id });
      const slot = active.get(id);
      if (slot?.turn) await engine.cancel(id, slot.turn.id);
      waiting.delete(id);
      await store.call("closeSession", { id });
      await driver.release?.({ sessionId: id });
      notify(id);
      return { ok: true, cancelled: cancelled.count };
    },
    // Opens the session's harness connection ahead of its first turn, which then reuses it (the host
    // calls this when a chat is about to be used). False for a closed or busy session, or a driver
    // that connects only when a turn runs.
    async prepare(id) {
      checkOpen();
      const { session, driver } = await driverFor(id);
      if (session.state === "closed" || typeof driver.prepare !== "function" || active.get(id)?.turn) return false;
      await driver.prepare({ session: { ...session, options: { ...session.options } } });
      return true;
    },
    // Lets an idle session's harness process go. The next turn reattaches.
    async release(id) {
      checkOpen();
      const { driver } = await driverFor(id);
      if (active.get(id)?.turn) return { released: false };
      await driver.release?.({ sessionId: id });
      return { released: true };
    },
    events(id, options = {}) { checkOpen(); return store.call("events", { ...options, id }); },
    async sessions(options = {}) { checkOpen(); return (await store.call("list", options)).map(publicSession); },
    watch(listener) {
      checkOpen();
      if (typeof listener !== "function") throw failure("INVALID_LISTENER", "A listener function is required");
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      if (shuttingDown) return shuttingDown;
      closed = true; waiting.clear(); listeners.clear();
      clearTimeout(storeWakeup); storeWakeup = null;
      shuttingDown = (async () => {
        const cancellations = [];
        for (const [id, slot] of active) {
          slot.controller.abort();
          if (slot.turn) cancellations.push(store.call("get", { id }).then(session => available.get(session.harness).cancel({ sessionId: id, turnId: slot.turn.id })));
        }
        await Promise.allSettled(cancellations);
        await Promise.allSettled([...available.values()].map(driver => driver.close?.()));
        await Promise.allSettled([...jobs]);
        await store.close();
      })();
      return shuttingDown;
    },
  };
  return Object.freeze(engine);
}

module.exports = { createNativeEngine, publicSession };
