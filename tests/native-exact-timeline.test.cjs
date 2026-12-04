"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { createNativeEngine } = require("../src/native-engine.cjs");

const time = "2026-11-01T00:00:00Z";
async function seed(dataRoot) {
  const initial = await createNativeEngine({ dataRoot });
  await initial.close();
  const db = new DatabaseSync(path.join(dataRoot, "orchestrator.sqlite"));
  try {
    // Reproduce an existing v2 database from before the additive index.
    db.exec("BEGIN; DROP INDEX IF EXISTS session_turn_entries");
    const addSession = db.prepare(`INSERT INTO sessions(id,workspace_id,harness,root,name,state,created_at,updated_at)
      VALUES(?,'w','fixture',?,'',?,?,?)`);
    addSession.run("local", __dirname, "unknown", time, time);
    addSession.run("other", __dirname, "closed", time, time);
    const addTurn = db.prepare(`INSERT INTO turns(id,session_id,client_id,digest,prompt,state,answer,error,created_at,updated_at)
      VALUES(?,?,?,'','prompt',?,'','',?,?)`);
    for (const [id, session, state] of [
      ["old", "local", "completed"], ["new", "local", "completed"],
      ["uncertain", "local", "unknown"], ["foreign", "other", "completed"],
    ]) addTurn.run(id, session, id, state, time, time);
    const add = db.prepare(`INSERT INTO entries(session_id,turn_id,key,kind,state,text,payload,created_at,updated_at)
      VALUES(?,?,?,?,'done',?,'{}',?,?)`);
    const addEntry = (sid, tid, key, text, kind = "assistant") => add.run(sid, tid, key, kind, text, time, time);
    addEntry("local", "old", "user:old", "old prompt", "user");
    addEntry("local", "new", "user:new", "queued next", "user");
    addEntry("local", "old", "old-a", "old output one");
    addEntry("local", "old", "old-b", "old output two");
    addEntry("other", "foreign", "user:foreign", "different session", "user");
    for (let i = 0; i < 1605; i++) addEntry("local", "new", `later-${i}`, `newer ${i}`);
    addEntry("local", "uncertain", "user:uncertain", "unresolved", "user");
    db.exec("COMMIT");
  } finally { db.close(); }
}

test("an exact turn is paginated in ordinal order, even behind over 1,600 later entries", async () => {
  const parent = path.resolve(__dirname, "../aiTemp/native-exact-timeline");
  fs.mkdirSync(parent, { recursive: true });
  const dataRoot = fs.mkdtempSync(path.join(parent, "case-"));
  let engine;
  try {
    await seed(dataRoot);
    engine = await createNativeEngine({ dataRoot });
    const generic = await engine.timeline("local", { limit: 2 });
    assert.deepEqual(generic.items.map(entry => entry.key), ["later-1604", "user:uncertain"]);
    assert.equal(generic.hasMore, true);
    const genericOlder = await engine.timeline("local", { before: generic.cursor, limit: 2 });
    assert.deepEqual(genericOlder.items.map(entry => entry.key), ["later-1602", "later-1603"]);
    assert.ok(genericOlder.items.every(entry => entry.ordinal < generic.cursor));

    const page = await engine.timeline("local", { turnId: "old", limit: 2 });
    assert.deepEqual(page.items.map(entry => entry.key), ["old-a", "old-b"]);
    assert.equal(page.hasMore, true);
    assert.equal(page.cursor, page.items[0].ordinal);
    const older = await engine.timeline("local", { turnId: "old", before: page.cursor, limit: 2 });
    assert.deepEqual(older.items.map(entry => entry.key), ["user:old"]);
    assert.equal(older.hasMore, false);
    assert.deepEqual(await engine.timeline("local", { turnId: "old", before: older.cursor, limit: 2 }),
      { items: [], cursor: older.cursor, hasMore: false });

    await assert.rejects(engine.timeline("local", { turnId: "foreign" }), { code: "TURN_NOT_FOUND" });
    await assert.rejects(engine.timeline("local", { turnId: "missing" }), { code: "TURN_NOT_FOUND" });
    await assert.rejects(engine.timeline("other", { turnId: "old" }), { code: "TURN_NOT_FOUND" });
    await assert.rejects(engine.timeline("unknown-session", { turnId: "old" }), { code: "SESSION_NOT_FOUND" });
    await assert.rejects(engine.timeline("local", { turnId: "../old" }), { code: "INVALID_ID" });
    await assert.rejects(engine.timeline("local", { turnId: "old", before: -1 }), { code: "INVALID_CURSOR" });
    assert.deepEqual((await engine.timeline("local", { turnId: "uncertain" })).items.map(entry => entry.key), ["user:uncertain"]);
    assert.equal((await engine.observe("local", "uncertain")).turnState, "unknown");

    const db = new DatabaseSync(path.join(dataRoot, "orchestrator.sqlite"), { readOnly: true });
    try {
      const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM entries
        WHERE session_id=? AND turn_id=? AND ordinal<? ORDER BY ordinal DESC LIMIT ?`).all("local", "old", 100, 3);
      assert.ok(plan.some(row => row.detail.includes("session_turn_entries")), "use the per-turn range index");
      assert.equal(db.prepare("PRAGMA user_version").get().user_version, 2, "the index does not block older releases");
    } finally { db.close(); }
  } finally {
    try { await engine?.close(); }
    finally { fs.rmSync(dataRoot, { recursive: true, force: true }); }
  }
});
