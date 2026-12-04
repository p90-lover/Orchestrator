"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const VALID_SETTLE_STATES = new Set(["completed", "failed", "cancelled", "unknown"]);
const MAX_TEXT = 1024 * 1024;
const SCHEMA_VERSION = 2;
// Timeline entries are the bounded projection the chat UI pages through.
// Approvals are entries too, so a pending request is found without a page limit.
const ITEM_KINDS = new Set(["tool", "reasoning", "plan", "notice"]);
const ITEM_STATES = new Set(["running", "completed", "failed", "declined", "info"]);
const APPROVAL_KINDS = new Set(["command", "fileChange", "permissions"]);
const DECISIONS = new Set(["accept", "acceptForSession", "decline", "cancel"]);
const RESOLVED_STATE = { accept: "approved", acceptForSession: "approved", decline: "declined", cancel: "cancelled" };
let db;
let owner;
const fail = (code, message) => Object.assign(new Error(message), { code });
const stamp = () => new Date().toISOString();
const text = (value, max = 65536) => {
  if (typeof value !== "string" || Buffer.byteLength(value) > max) throw fail("INVALID_INPUT", "Invalid or oversized text");
  return value;
};
const identifier = value => {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw fail("INVALID_ID", "Invalid identifier");
  return value;
};
const pageSize = value => Number.isInteger(value) && value > 0 && value <= 200 ? value : 50;
const query = (sql, ...values) => db.prepare(sql).get(...values);
const run = (sql, ...values) => db.prepare(sql).run(...values);
const session = id => query("SELECT * FROM sessions WHERE id=?", identifier(id));
const turn = (sessionId, turnId) => query("SELECT * FROM turns WHERE session_id=? AND id=?", identifier(sessionId), identifier(turnId));
function requireSession(id) {
  const value = session(id);
  if (!value) throw fail("SESSION_NOT_FOUND", "Session does not exist");
  return value;
}
function event(sessionId, turnId, type, payload = {}) {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 65536) throw fail("EVENT_TOO_LARGE", "Event exceeds its limit");
  const result = run("INSERT INTO events(session_id,turn_id,type,payload,created_at) VALUES(?,?,?,?,?)", sessionId, turnId, type, body, stamp());
  return Number(result.lastInsertRowid);
}
function transaction(work) {
  db.exec("BEGIN IMMEDIATE");
  try { const value = work(); db.exec("COMMIT"); return value; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}
function settleSession(id) {
  const unresolved = query("SELECT state FROM turns WHERE session_id=? AND state IN ('running','unknown','queued') ORDER BY CASE state WHEN 'unknown' THEN 0 WHEN 'running' THEN 1 ELSE 2 END, ordinal LIMIT 1", id);
  run("UPDATE sessions SET state=?,updated_at=? WHERE id=?", unresolved?.state === "unknown" ? "unknown" : unresolved ? "working" : "idle", stamp(), id);
}
const entryKey = value => {
  if (typeof value !== "string" || !/^[\w.:-]{1,200}$/.test(value)) throw fail("INVALID_ID", "Invalid entry key");
  return value;
};
const json = (value, max = 65536) => {
  const body = JSON.stringify(value ?? {});
  if (Buffer.byteLength(body) > max) throw fail("INVALID_INPUT", "Entry detail exceeds its limit");
  return body;
};
const entry = (sessionId, key) => query("SELECT * FROM entries WHERE session_id=? AND key=?", sessionId, key);
const publicEntry = row => row && ({ ordinal: row.ordinal, turnId: row.turn_id, key: row.key, kind: row.kind, state: row.state, text: row.text,
  detail: JSON.parse(row.payload), createdAt: row.created_at, updatedAt: row.updated_at });
function addEntry(sessionId, turnId, key, kind, state, value, payload = "{}") {
  const at = stamp();
  run("INSERT INTO entries(session_id,turn_id,key,kind,state,text,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", sessionId, turnId, key, kind, state, value, payload, at, at);
  return entry(sessionId, key);
}
function runningTurn(id, turnId) {
  const current = turn(id, turnId);
  if (!current) throw fail("TURN_NOT_FOUND", "Turn does not exist");
  if (current.state !== "running") throw fail("TURN_NOT_RUNNING", "Turn no longer accepts output");
  return current;
}
// A request that outlives its turn can never be answered; mark it so the UI
// stops offering a decision nobody is waiting for.
function closeTurnEntries(sessionId, turnId, state) {
  const at = stamp();
  run("UPDATE entries SET state='expired',updated_at=? WHERE session_id=? AND turn_id=? AND kind='approval' AND state='pending'", at, sessionId, turnId);
  run("UPDATE entries SET state='done',updated_at=? WHERE session_id=? AND turn_id=? AND kind='assistant' AND state='streaming'", at, sessionId, turnId);
  // A tool still marked running when its turn ends did not finish normally.
  run("UPDATE entries SET state=?,updated_at=? WHERE session_id=? AND turn_id=? AND state='running'", state === "completed" ? "completed" : "interrupted", at, sessionId, turnId);
}

const operations = {
  create({ id = randomUUID(), workspaceId, harness, root, name = "", options = {} }) {
    identifier(id); identifier(workspaceId); identifier(harness); text(root, 4096); text(name, 200);
    if (!path.isAbsolute(root)) throw fail("INVALID_ROOT", "Session root must be absolute");
    if (!options || typeof options !== "object" || Array.isArray(options)) throw fail("INVALID_INPUT", "Session options must be an object");
    const settings = json(options, 4096);
    return transaction(() => {
      const at = stamp();
      run("INSERT INTO sessions(id,workspace_id,harness,root,name,state,created_at,updated_at,provider_ref,options) VALUES(?,?,?,?,?,'idle',?,?,'',?)", id, workspaceId, harness, root, name, at, at, settings);
      event(id, null, "session.created");
      return session(id);
    });
  },
  setProviderRef({ id, ref }) {
    text(ref, 512);
    if (!ref) throw fail("INVALID_INPUT", "Provider reference must not be empty");
    return transaction(() => {
      requireSession(id);
      run("UPDATE sessions SET provider_ref=?,updated_at=? WHERE id=?", ref, stamp(), id);
      event(id, null, "session.attached");
      return session(id);
    });
  },
  get({ id }) { return requireSession(id); },
  list({ after = "", limit = 50 } = {}) {
    text(after, 128);
    return db.prepare("SELECT * FROM sessions WHERE id>? ORDER BY id LIMIT ?").all(after, pageSize(limit));
  },
  enqueue({ id, prompt, clientMessageId, capacity = 32 }) {
    identifier(clientMessageId); text(prompt);
    if (!prompt.trim()) throw fail("INVALID_INPUT", "Message must not be empty");
    const digest = createHash("sha256").update(prompt).digest("hex");
    return transaction(() => {
      const current = requireSession(id);
      if (current.state === "closed") throw fail("SESSION_CLOSED", "Session has ended");
      const previous = query("SELECT * FROM turns WHERE session_id=? AND client_id=?", id, clientMessageId);
      if (previous) {
        if (previous.digest !== digest) throw fail("IDEMPOTENCY_CONFLICT", "Client message ID belongs to different input");
        return { ...previous, duplicate: true };
      }
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) throw fail("INVALID_CAPACITY", "Queue capacity must be 1-100");
      const queued = query("SELECT COUNT(*) AS count FROM turns WHERE session_id=? AND state IN ('queued','running','unknown')", id).count;
      if (queued >= capacity) throw fail("QUEUE_FULL", "Session queue is full");
      const turnId = randomUUID(), at = stamp();
      run("INSERT INTO turns(id,session_id,client_id,digest,prompt,state,answer,error,created_at,updated_at) VALUES(?,?,?,?,?,'queued','','',?,?)", turnId, id, clientMessageId, digest, prompt, at, at);
      addEntry(id, turnId, `user:${turnId}`, "user", "done", prompt);
      settleSession(id);
      event(id, turnId, "turn.accepted");
      return turn(id, turnId);
    });
  },
  // Steering adds input to the running turn. It is recorded under its own client
  // ID, so a repeated steer is recognised instead of being delivered twice.
  steer({ id, turnId, prompt, clientMessageId }) {
    identifier(clientMessageId); text(prompt);
    if (!prompt.trim()) throw fail("INVALID_INPUT", "Message must not be empty");
    return transaction(() => {
      requireSession(id);
      const key = `user:${identifier(turnId)}:steer:${clientMessageId}`;
      const previous = entry(id, key);
      if (previous) {
        if (previous.text !== prompt) throw fail("IDEMPOTENCY_CONFLICT", "Client message ID belongs to different input");
        return { ...publicEntry(previous), duplicate: true };
      }
      runningTurn(id, turnId);
      const added = addEntry(id, turnId, key, "user", "done", prompt, json({ steer: true }));
      event(id, turnId, "turn.steered");
      return publicEntry(added);
    });
  },
  claim({ id }) {
    return transaction(() => {
      const current = requireSession(id);
      if (current.state === "closed" || query("SELECT id FROM turns WHERE session_id=? AND state IN ('running','unknown') LIMIT 1", id)) return null;
      const next = query("SELECT * FROM turns WHERE session_id=? AND state='queued' ORDER BY ordinal LIMIT 1", id);
      if (!next) return null;
      const at = stamp();
      run("UPDATE turns SET state='running',updated_at=? WHERE id=?", at, next.id);
      settleSession(id);
      event(id, next.id, "turn.started");
      return turn(id, next.id);
    });
  },
  append({ id, turnId, delta, segment = "" }) {
    text(delta, 16384);
    if (segment !== "") entryKey(segment);
    return transaction(() => {
      const current = runningTurn(id, turnId);
      if (Buffer.byteLength(current.answer) + Buffer.byteLength(delta) > MAX_TEXT) throw fail("OUTPUT_LIMIT", "Turn output exceeds its limit");
      const at = stamp();
      run("UPDATE turns SET answer=answer||?,updated_at=? WHERE id=?", delta, at, turnId);
      // One assistant entry per provider message, so commentary between tool
      // calls stays in order instead of merging into one block.
      const key = `text:${turnId}:${segment || "main"}`;
      if (entry(id, key)) run("UPDATE entries SET text=text||?,updated_at=? WHERE session_id=? AND key=?", delta, at, id, key);
      else addEntry(id, turnId, key, "assistant", "streaming", delta);
      return { sequence: event(id, turnId, "text.delta", { text: delta, ...(segment ? { segment } : {}) }) };
    });
  },
  item({ id, turnId, key, kind, state, text: summary = "", detail = {} }) {
    entryKey(key); text(summary);
    if (!ITEM_KINDS.has(kind)) throw fail("INVALID_INPUT", "Unsupported item kind");
    if (!ITEM_STATES.has(state)) throw fail("INVALID_INPUT", "Unsupported item state");
    const payload = json(detail);
    return transaction(() => {
      runningTurn(id, turnId);
      const name = `item:${key}`;
      const previous = entry(id, name);
      if (previous && previous.kind !== kind) throw fail("INVALID_INPUT", "Item kind cannot change");
      if (previous) run("UPDATE entries SET state=?,text=?,payload=?,updated_at=? WHERE ordinal=?", state, summary, payload, stamp(), previous.ordinal);
      else addEntry(id, turnId, name, kind, state, summary, payload);
      const sequence = event(id, turnId, "item.updated", { key, kind, state });
      return { sequence, entry: publicEntry(entry(id, name)) };
    });
  },
  requestApproval({ id, turnId, requestId, kind, title, detail = {} }) {
    entryKey(requestId); text(title, 4096);
    if (!APPROVAL_KINDS.has(kind)) throw fail("INVALID_INPUT", "Unsupported approval kind");
    const payload = json({ ...detail, approvalKind: kind });
    return transaction(() => {
      const name = `approval:${requestId}`;
      const previous = entry(id, name);
      if (previous) return { ...publicEntry(previous), duplicate: true };
      runningTurn(id, turnId);
      const added = addEntry(id, turnId, name, "approval", "pending", title, payload);
      event(id, turnId, "approval.requested", { requestId, kind });
      return publicEntry(added);
    });
  },
  resolveApproval({ id, requestId, decision, rationale = "" }) {
    entryKey(requestId); text(rationale, 2000);
    if (!DECISIONS.has(decision)) throw fail("INVALID_INPUT", "Unsupported approval decision");
    return transaction(() => {
      requireSession(id);
      const current = entry(id, `approval:${requestId}`);
      if (!current) throw fail("APPROVAL_NOT_FOUND", "Approval request does not exist");
      // Only a pending request takes a decision; a repeated or late answer must
      // never be applied to something else.
      if (current.state !== "pending") return { ...publicEntry(current), stale: true };
      const payload = json({ ...JSON.parse(current.payload), decision, ...(rationale ? { rationale } : {}) });
      run("UPDATE entries SET state=?,payload=?,updated_at=? WHERE ordinal=?", RESOLVED_STATE[decision], payload, stamp(), current.ordinal);
      event(id, current.turn_id, "approval.resolved", { requestId, decision });
      return publicEntry(entry(id, current.key));
    });
  },
  pendingApprovals({ id }) {
    requireSession(id);
    return db.prepare("SELECT * FROM entries WHERE session_id=? AND kind='approval' AND state='pending' ORDER BY ordinal LIMIT 50").all(id).map(publicEntry);
  },
  // Pages run backwards from the newest entry: `before` is the smallest ordinal
  // already shown, 0 for the newest page. A turn filter keeps that same cursor
  // contract but never scans entries from unrelated turns.
  timeline({ id, before = 0, limit = 50, turnId = null }) {
    requireSession(id);
    if (!Number.isSafeInteger(before) || before < 0) throw fail("INVALID_CURSOR", "Invalid timeline cursor");
    const args = [id];
    let where = "session_id=?";
    if (turnId !== null) {
      if (!query("SELECT 1 FROM turns WHERE session_id=? AND id=?", id, identifier(turnId))) {
        throw fail("TURN_NOT_FOUND", "Turn does not belong to this session");
      }
      where += " AND turn_id=?";
      args.push(turnId);
    }
    // With a simple upper bound an older page can seek to its cursor.
    if (before !== 0) {
      where += " AND ordinal<?";
      args.push(before);
    }
    const size = pageSize(limit);
    const rows = db.prepare(`SELECT * FROM entries WHERE ${where} ORDER BY ordinal DESC LIMIT ?`).all(...args, size + 1);
    const hasMore = rows.length > size;
    if (hasMore) rows.pop();
    rows.reverse();
    return { items: rows.map(publicEntry), cursor: rows[0]?.ordinal ?? before, hasMore };
  },
  settle({ id, turnId, state, error = "" }) {
    if (!VALID_SETTLE_STATES.has(state)) throw fail("INVALID_STATE", "Invalid terminal state");
    text(error, 2000);
    return transaction(() => {
      const current = turn(id, turnId);
      if (!current) throw fail("TURN_NOT_FOUND", "Turn does not exist");
      if (TERMINAL.has(current.state)) return current;
      if (state !== "cancelled" && current.state !== "running") throw fail("INVALID_TRANSITION", "Only a running turn can complete or fail");
      run("UPDATE turns SET state=?,error=?,updated_at=? WHERE id=?", state, error, stamp(), turnId);
      closeTurnEntries(id, turnId, state);
      settleSession(id);
      event(id, turnId, `turn.${state}`, { error });
      return turn(id, turnId);
    });
  },
  observe({ id, turnId = null }) {
    const current = requireSession(id);
    const selected = turnId ? turn(id, turnId) : query("SELECT * FROM turns WHERE session_id=? ORDER BY ordinal DESC LIMIT 1", id);
    if (turnId && !selected) throw fail("TURN_NOT_FOUND", "Turn does not belong to this session");
    const waiting = query("SELECT COUNT(*) AS count FROM entries WHERE session_id=? AND kind='approval' AND state='pending'", id).count;
    return { session: current, turn: selected ?? null, pendingApprovals: waiting };
  },
  events({ id, after = 0, limit = 50 }) {
    requireSession(id);
    if (!Number.isSafeInteger(after) || after < 0) throw fail("INVALID_CURSOR", "Invalid event cursor");
    const items = db.prepare("SELECT sequence,turn_id AS turnId,type,payload,created_at AS createdAt FROM events WHERE session_id=? AND sequence>? ORDER BY sequence LIMIT ?").all(id, after, pageSize(limit) + 1);
    const hasMore = items.length > pageSize(limit);
    if (hasMore) items.pop();
    return { items: items.map(item => ({ ...item, payload: JSON.parse(item.payload) })), cursor: items.at(-1)?.sequence ?? after, hasMore };
  },
  markUndelivered({ id, key }) {
    entryKey(key);
    return transaction(() => {
      const current = entry(id, key);
      if (!current || current.kind !== "user") throw fail("ENTRY_NOT_FOUND", "Input entry does not exist");
      run("UPDATE entries SET state='undelivered',updated_at=? WHERE ordinal=?", stamp(), current.ordinal);
      return publicEntry(entry(id, key));
    });
  },
  // Cancels work that has not started (and work whose outcome is unknown) so a
  // closing session cannot pick up its next turn. The running turn is left to
  // the engine, which owns the harness that is executing it.
  cancelPending({ id }) {
    return transaction(() => {
      requireSession(id);
      const rows = db.prepare("SELECT id FROM turns WHERE session_id=? AND state IN ('queued','unknown') ORDER BY ordinal").all(id);
      for (const row of rows) {
        run("UPDATE turns SET state='cancelled',updated_at=? WHERE id=?", stamp(), row.id);
        closeTurnEntries(id, row.id, "cancelled");
        event(id, row.id, "turn.cancelled", { error: "" });
      }
      settleSession(id);
      return { count: rows.length };
    });
  },
  closeSession({ id }) {
    return transaction(() => {
      requireSession(id);
      if (query("SELECT id FROM turns WHERE session_id=? AND state IN ('running','queued','unknown') LIMIT 1", id)) throw fail("SESSION_BUSY", "Cancel unresolved turns before closing a session");
      run("UPDATE sessions SET state='closed',updated_at=? WHERE id=?", stamp(), id);
      event(id, null, "session.closed");
      return { ok: true };
    });
  },
};

// Runs only as the store's worker. A host may load this file on its main thread
// (to check that its modules load); there it does nothing.
function start() {
try {
  const root = workerData.dataRoot;
  if (typeof root !== "string" || !path.isAbsolute(root)) throw fail("INVALID_DATA_ROOT", "Native store requires an explicit absolute data directory");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // A separate SQLite lock is released by the OS after a crash; holding it does
  // not keep the product database in an uncommitted transaction.
  owner = new DatabaseSync(path.join(root, "coordinator-owner.sqlite"));
  try { owner.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE"); }
  catch { throw fail("STORE_IN_USE", "Another coordinator owns this data directory"); }
  db = new DatabaseSync(path.join(root, "orchestrator.sqlite"));
  let version;
  try {
    const row = query("PRAGMA user_version");
    if (!row || typeof row.user_version !== "number") {
      throw fail("DATABASE_CORRUPT", "Database header is invalid");
    }
    version = row.user_version;
    if (version === 1 || version === 2) {
      db.prepare("SELECT id,workspace_id,harness,root,name,state,created_at,updated_at FROM sessions LIMIT 0").all();
      db.prepare("SELECT ordinal,id,session_id,client_id,digest,prompt,state,answer,error,created_at,updated_at FROM turns LIMIT 0").all();
      db.prepare("SELECT sequence,session_id,turn_id,type,payload,created_at FROM events LIMIT 0").all();
    }
    if (version === 2) {
      db.prepare("SELECT provider_ref,options FROM sessions LIMIT 0").all();
      db.prepare("SELECT ordinal,session_id,turn_id,key,kind,state,text,payload,created_at,updated_at FROM entries LIMIT 0").all();
    }
  } catch (err) {
    if (err.code === "DATABASE_CORRUPT") throw err;
    throw fail("DATABASE_CORRUPT", `Database header or schema check failed: ${err.message}`);
  }
  if (version < 0 || version > SCHEMA_VERSION) throw fail("SCHEMA_UNSUPPORTED", "Native store schema is newer than this runtime");
  db.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000");
  if (version === 0) transaction(() => {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,harness TEXT NOT NULL,root TEXT NOT NULL,name TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE turns(ordinal INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,session_id TEXT NOT NULL REFERENCES sessions(id),client_id TEXT NOT NULL,digest TEXT NOT NULL,prompt TEXT NOT NULL,state TEXT NOT NULL,answer TEXT NOT NULL,error TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(session_id,client_id));
      CREATE INDEX turn_queue ON turns(session_id,state,ordinal);
      CREATE TABLE events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL REFERENCES sessions(id),turn_id TEXT,type TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX session_events ON events(session_id,sequence); PRAGMA user_version=1;`);
  });
  // Version 2 adds the chat timeline and the harness's own thread reference.
  // Version-1 turns get their prompt and answer as entries so old sessions
  // still show their history.
  if (version <= 1) transaction(() => {
    db.exec(`ALTER TABLE sessions ADD COLUMN provider_ref TEXT NOT NULL DEFAULT '';
      ALTER TABLE sessions ADD COLUMN options TEXT NOT NULL DEFAULT '{}';
      CREATE TABLE entries(ordinal INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL REFERENCES sessions(id),turn_id TEXT,key TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,text TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(session_id,key));
      CREATE INDEX session_entries ON entries(session_id,ordinal);
      INSERT INTO entries(session_id,turn_id,key,kind,state,text,payload,created_at,updated_at)
        SELECT session_id,turn_id,key,kind,'done',body,'{}',at,at FROM (
          SELECT session_id,id AS turn_id,'user:'||id AS key,'user' AS kind,prompt AS body,created_at AS at,ordinal,0 AS part FROM turns
          UNION ALL SELECT session_id,id,'text:'||id||':main','assistant',answer,updated_at,ordinal,1 FROM turns WHERE answer<>'')
        ORDER BY ordinal,part;
      PRAGMA user_version=2;`);
  });
  // Additive index: existing v2 databases get it on first open, and older
  // binaries can still read the same database without a schema version change.
  db.exec("CREATE INDEX IF NOT EXISTS session_turn_entries ON entries(session_id,turn_id,ordinal)");
  transaction(() => {
    const running = db.prepare("SELECT id,session_id FROM turns WHERE state='running'").all();
    const touchedSessions = new Set();
    for (const item of running) {
      run("UPDATE turns SET state='unknown',error='Coordinator stopped before outcome was confirmed',updated_at=? WHERE id=?", stamp(), item.id);
      closeTurnEntries(item.session_id, item.id, "unknown");
      event(item.session_id, item.id, "turn.unknown");
      touchedSessions.add(item.session_id);
    }
    for (const sessionId of touchedSessions) {
      settleSession(sessionId);
    }
  });
  parentPort.postMessage({ ready: true });
  parentPort.on("message", ({ requestId, operation, args }) => {
    try {
      if (operation === "close") {
        db.close(); owner.close();
        parentPort.postMessage({ requestId, result: { ok: true } });
        parentPort.close();
        return;
      }
      if (!Object.hasOwn(operations, operation)) throw fail("UNKNOWN_OPERATION", "Unsupported store operation");
      parentPort.postMessage({ requestId, result: operations[operation](args ?? {}) });
    } catch (error) { parentPort.postMessage({ requestId, error: { code: error.code ?? "STORE_ERROR", message: error.code?.startsWith("ERR_SQLITE") ? "Native storage operation failed" : error.message } }); }
  });
} catch (error) {
  try { db?.close(); } catch {}
  try { owner?.close(); } catch {}
  parentPort.postMessage({ startupError: { code: error.code ?? "STORE_ERROR", message: error.message } });
  parentPort.close();
}
}

if (parentPort) start();
