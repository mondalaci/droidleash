const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openDb } = require("../lib/db");
const { Store } = require("../lib/store");

function tempDb() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "smsbridge-")), "test.db");
  return { file, db: openDb(file) };
}

test("messages and unread state survive reopening the database", () => {
  const { file, db } = tempDb();
  const store = new Store(db);
  store.add({ sender: "Anna", text: "A kódod: 483920. Ne oszd meg." });
  store.add({ sender: "Édesanyám", text: "", kind: "missed-call" });
  assert.strictEqual(store.unreadCount, 2);
  db.close();

  const reopened = new Store(openDb(file));
  assert.strictEqual(reopened.unreadCount, 2);
  const msgs = reopened.messages;
  assert.strictEqual(msgs.length, 2);
  assert.strictEqual(msgs[0].kind, "missed-call");        // newest first
  assert.strictEqual(msgs[1].code.code, "483920");        // token rehydrated from the row
  assert.strictEqual(reopened.markAllRead(), 2);
  assert.strictEqual(reopened.unreadCount, 0);
});

test("settings round-trip", () => {
  const { db } = tempDb();
  const store = new Store(db);
  assert.strictEqual(store.setting("muted", "0"), "0");
  store.setSetting("muted", "1");
  assert.strictEqual(store.setting("muted"), "1");
  db.close();
});
