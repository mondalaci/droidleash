const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openDb } = require("../lib/db");
const { Store } = require("../lib/store");

function tempDb() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "droidleash-")), "test.db");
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

test("recent senders collapse to one entry each, newest first", () => {
  const { db } = tempDb();
  const store = new Store(db);
  store.add({ sender: "Anna", text: "elso", avatar: "/a.png" });
  store.add({ sender: "Bence", text: "masodik" });
  store.add({ sender: "Anna", text: "harmadik", avatar: "/b.png" });
  const people = store.contacts();
  assert.deepStrictEqual(people.map((c) => c.sender), ["Anna", "Bence"]);
  assert.strictEqual(people[0].avatar, "/b.png");          // newest avatar wins
  assert.strictEqual(people[1].avatar, null);
  assert.strictEqual(store.contacts(1).length, 1);         // capped
  db.close();
});

test("phone book syncs, pins, reorders, and survives a re-sync", () => {
  const { db } = tempDb();
  const store = new Store(db);
  store.syncContacts([
    { key: "36301112233", name: "Anna", number: "+36 30 111 2233", photo: "/a.jpg" },
    { key: "36304445566", name: "Bence", number: "+36 30 444 5566" },
    { key: "36307778899", name: "Kata", number: "+36 30 777 8899" },
  ]);
  assert.strictEqual(store.phonebook().length, 3);
  assert.strictEqual(store.strip().length, 0);             // nothing pinned yet

  store.pin("36304445566");
  store.pin("36301112233");
  assert.deepStrictEqual(store.strip().map((c) => c.name), ["Bence", "Anna"]);

  store.reorderStrip(["36301112233", "36304445566"]);
  assert.deepStrictEqual(store.strip().map((c) => c.name), ["Anna", "Bence"]);
  assert.strictEqual(store.snapshot("all").contacts.length, 2);

  // a re-sync without a photo keeps the one already cached, and keeps the pins
  const res = store.syncContacts([
    { key: "36301112233", name: "Anna K.", number: "+36 30 111 2233" },
    { key: "36304445566", name: "Bence", number: "+36 30 444 5566" },
  ]);
  assert.strictEqual(res.removed.length, 1);
  assert.strictEqual(store.phonebook().length, 2);
  assert.deepStrictEqual(store.strip().map((c) => c.name), ["Anna K.", "Bence"]);
  assert.strictEqual(store.getContact("36301112233").avatar, "/a.jpg");

  store.unpin("36301112233");
  assert.deepStrictEqual(store.strip().map((c) => c.name), ["Bence"]);
  db.close();
});

test("a message row borrows the phone-book photo by name or number", () => {
  const { db } = tempDb();
  const store = new Store(db);
  store.syncContacts([
    { key: "36301112233", name: "Anna", number: "+36 30 111 2233", photo: "/anna.jpg" },
    { key: "36304445566", name: "Bence", number: "+36 30 444 5566" },
  ]);
  assert.strictEqual(store.photoFor("Anna"), "/anna.jpg");
  assert.strictEqual(store.photoFor("+36 30 111 2233"), "/anna.jpg");
  assert.strictEqual(store.photoFor("Bence"), null);        // in the book, but no photo
  assert.strictEqual(store.photoFor("Ismeretlen"), null);

  store.add({ sender: "Anna", text: "szia" });
  assert.strictEqual(store.snapshot("all").messages[0].avatar, "/anna.jpg");
  assert.strictEqual(store.findContact("Anna").number, "+36 30 111 2233");
  assert.strictEqual(store.findContact("36301112233").name, "Anna");
  db.close();
});

test("message rows show the phone-book name for a known number, with the number for tooltips", () => {
  const { db } = tempDb();
  const store = new Store(db);
  store.syncContacts([
    { key: "36301704542", name: "András", number: "+36 30 170 4542", photo: "/andras.jpg" },
  ]);
  store.add({ sender: "+36301704542", text: "", kind: "missed-call", ts: 1000, callId: 1 });
  store.add({ sender: "+36309999999", text: "", kind: "missed-call", ts: 2000, callId: 2 });

  const rows = store.snapshot("all").messages;
  assert.strictEqual(rows[0].sender, "+36309999999");
  assert.strictEqual(rows[0].number, "+36309999999");
  assert.strictEqual(rows[1].sender, "András");
  assert.strictEqual(rows[1].number, "+36 30 170 4542");
  assert.strictEqual(rows[1].avatar, "/andras.jpg");
  db.close();
});

test("missed calls keep the phone's timestamp and dedupe by call log id", () => {
  const { file, db } = tempDb();
  const store = new Store(db);
  const ts = 1797360000000;
  const first = store.add({ sender: "+36301234567", text: "", kind: "missed-call", ts, callId: 41 });
  assert.strictEqual(first.ts, ts);
  assert.strictEqual(first.callId, 41);
  assert.strictEqual(first.duplicate, undefined);

  const again = store.add({ sender: "+36301234567", text: "", kind: "missed-call", ts, callId: 41 });
  assert.strictEqual(again.duplicate, true);
  assert.strictEqual(again.id, first.id);
  assert.strictEqual(store.messages.length, 1);

  store.add({ sender: "+36307654321", text: "", kind: "missed-call", ts: ts + 60000, callId: 42 });
  assert.strictEqual(store.unreadCount, 2);
  db.close();

  const reopened = new Store(openDb(file));
  assert.strictEqual(reopened.messages.length, 2);
  assert.strictEqual(reopened.messages[0].callId, 42);
  assert.strictEqual(reopened.messages[1].ts, ts);
  reopened.db.close();
});

test("a call the phone has acknowledged stops counting as unread", () => {
  const { db } = tempDb();
  const store = new Store(db);
  store.add({ sender: "+36301234567", text: "", kind: "missed-call", ts: 1000, callId: 41 });
  store.add({ sender: "+36307654321", text: "", kind: "missed-call", ts: 2000, callId: 42 });
  store.add({ sender: "Anna", text: "Szia" });
  assert.strictEqual(store.unreadCount, 3);

  // 41 was looked at on the phone; 99 is a call this desktop never stored
  assert.strictEqual(store.markCallsRead([41, 99]), 1);
  assert.strictEqual(store.unreadCount, 2);
  assert.strictEqual(store.messages.find((m) => m.callId === 41).unread, false);
  assert.strictEqual(store.markCallsRead([41]), 0);            // already read
  assert.strictEqual(store.markCallsRead(["nonsense", null]), 0);
  assert.strictEqual(store.unreadCount, 2);
  db.close();
});

test("unread missed calls keep the phone-side ids and senders for dismissing", () => {
  const { db } = tempDb();
  const store = new Store(db);
  store.add({ sender: "+36301234567", text: "", kind: "missed-call", ts: 1000, callId: 41 });
  store.add({ sender: "+36307654321", text: "", kind: "missed-call", ts: 2000, callId: 42 });
  store.add({ sender: "Anna", text: "Szia" });
  store.markCallsRead([41]);

  assert.deepStrictEqual(store.unreadCalls(), [
    { id: 2, sender: "+36307654321", callId: 42 },
  ]);
  store.markRead(2);
  assert.deepStrictEqual(store.unreadCalls(), []);
  db.close();
});

test("an old database without call_id is migrated in place", () => {
  const { file, db } = tempDb();
  db.exec("DROP TABLE messages");
  db.exec(`CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '', avatar TEXT, kind TEXT NOT NULL DEFAULT 'sms',
    code TEXT, code_raw TEXT, ts INTEGER NOT NULL, unread INTEGER NOT NULL DEFAULT 1)`);
  db.exec("INSERT INTO messages (sender, text, kind, ts) VALUES ('Anna', 'Szia', 'sms', 100)");
  db.close();

  const migrated = new Store(openDb(file));
  assert.strictEqual(migrated.messages.length, 1);
  const msg = migrated.add({ sender: "+36301234567", text: "", kind: "missed-call", ts: 200, callId: 7 });
  assert.strictEqual(msg.callId, 7);
  assert.strictEqual(migrated.add({ sender: "+36301234567", text: "", kind: "missed-call", ts: 200, callId: 7 }).duplicate, true);
  migrated.db.close();
});

test("settings round-trip", () => {
  const { db } = tempDb();
  const store = new Store(db);
  assert.strictEqual(store.setting("muted", "0"), "0");
  store.setSetting("muted", "1");
  assert.strictEqual(store.setting("muted"), "1");
  db.close();
});
