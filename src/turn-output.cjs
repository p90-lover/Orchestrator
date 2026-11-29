"use strict";

const failure = (code, message) => Object.assign(new Error(message), { code });

// Serialises one turn's output into storage in the order the harness produced
// it. Text is batched (at most `delayMs` or `maxBatchBytes` per write) and a
// batch never spans two assistant messages. Every other record first flushes the
// text before it, so a tool call never lands ahead of the words that led to it.
function createTurnOutput({ write, delayMs = 50, maxBatchBytes = 16384, maxBufferedBytes = 65536 } = {}) {
  if (typeof write !== "function") throw failure("INVALID_ARGUMENT", "A write function is required");
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 100) throw failure("INVALID_DELAY", "Flush delay must be between 0 and 100 ms");
  if (!Number.isInteger(maxBatchBytes) || maxBatchBytes < 1 || maxBatchBytes > 16384) throw failure("INVALID_BATCH_SIZE", "Max batch size must be 1-16384 bytes");
  if (!Number.isInteger(maxBufferedBytes) || maxBufferedBytes < maxBatchBytes) throw failure("INVALID_BUFFER_SIZE", "Max buffered bytes must be at least maxBatchBytes");

  let lane = Promise.resolve();
  let laneBytes = 0;
  let pending = null;
  let timer = null;
  let stored = null;
  let closed = false;

  // A failed output write ends the turn's output. A `soft` record is a request
  // that can be refused on its own (a steer, say): its error goes back to that
  // caller and the turn keeps writing.
  function enqueue(record, bytes, soft = false) {
    laneBytes += bytes;
    const result = lane.then(() => {
      if (stored) throw stored;
      return write(record);
    });
    lane = result.then(() => { laneBytes -= bytes; }, error => { laneBytes -= bytes; if (!soft) stored ??= error; });
    return result;
  }
  function flushText() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!pending) return Promise.resolve();
    const batch = pending;
    pending = null;
    const result = enqueue({ type: "text", segment: batch.segment, text: batch.text }, batch.bytes);
    result.then(value => { for (const waiter of batch.waiters) waiter.resolve(value); },
      error => { for (const waiter of batch.waiters) waiter.reject(error); });
    result.catch(() => {});
    return result;
  }
  function usable() {
    if (closed) return failure("OUTPUT_CLOSED", "Turn output is closed");
    return stored;
  }

  return Object.freeze({
    text(delta, segment = "") {
      if (typeof delta !== "string") return Promise.reject(failure("INVALID_INPUT", "Text delta must be a string"));
      if (typeof segment !== "string") return Promise.reject(failure("INVALID_INPUT", "Text segment must be a string"));
      const problem = usable();
      if (problem) return Promise.reject(problem);
      if (!delta) return Promise.resolve();
      const bytes = Buffer.byteLength(delta);
      if (bytes > maxBatchBytes) return Promise.reject(failure("INVALID_INPUT", "Single text delta exceeds max batch size"));
      if (pending && (pending.segment !== segment || pending.bytes + bytes > maxBatchBytes)) flushText();
      if (laneBytes + (pending?.bytes ?? 0) + bytes > maxBufferedBytes) return Promise.reject(failure("BUFFER_OVERFLOW", "Buffered text limit exceeded"));
      pending ??= { segment, text: "", bytes: 0, waiters: [] };
      pending.text += delta;
      pending.bytes += bytes;
      const accepted = new Promise((resolve, reject) => pending.waiters.push({ resolve, reject }));
      if (pending.bytes >= maxBatchBytes) flushText();
      else if (!timer) timer = setTimeout(() => { timer = null; flushText(); }, delayMs);
      return accepted;
    },
    // Writes a non-text record after all text received before it.
    record(value, { bytes = 0, soft = false } = {}) {
      const problem = usable();
      if (problem) return Promise.reject(problem);
      flushText();
      return enqueue(value, bytes, soft);
    },
    async flush() {
      flushText();
      await lane;
      if (stored) throw stored;
    },
    async dispose() {
      closed = true;
      if (timer) { clearTimeout(timer); timer = null; }
      const discarded = pending;
      pending = null;
      for (const waiter of discarded?.waiters ?? []) waiter.reject(stored ?? failure("OUTPUT_CLOSED", "Turn output closed before flush"));
      await lane;
    },
    get failure() { return stored; },
  });
}

module.exports = { createTurnOutput };
