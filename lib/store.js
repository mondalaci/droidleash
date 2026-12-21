// Message store on SQLite. Same surface the rest of the app already uses.

const { extractToken } = require("./tokens");

const toMsg = (r) => r && ({
  id: r.id,
  sender: r.sender,
  text: r.text,
  avatar: r.avatar,
  kind: r.kind,
  code: r.code ? { display: r.code, code: r.code_raw } : null,
  ts: r.ts,
  unread: !!r.unread,
  callId: r.call_id == null ? null : r.call_id,
});

const toContact = (r) => r && ({
  key: r.key,
  name: r.name,
  number: r.number,
  avatar: r.photo || null,
  pinned: r.sort != null,
});

// the last nine digits are what survives country codes and formatting
const lastNine = (number) => String(number || "").replace(/\D/g, "").slice(-9);

class Store {
  constructor(db) {
    this.db = db;
    this._insert = db.prepare(
      `INSERT INTO messages (sender, text, avatar, kind, code, code_raw, ts, unread, call_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`);
    this._byId = db.prepare(`SELECT * FROM messages WHERE id = ?`);
    this._byCallId = db.prepare(`SELECT * FROM messages WHERE call_id = ?`);
    this._all = db.prepare(`SELECT * FROM messages ORDER BY ts DESC, id DESC`);
    this._unread = db.prepare(`SELECT * FROM messages WHERE unread = 1 ORDER BY ts DESC, id DESC`);
    this._count = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE unread = 1`);
    this._markAll = db.prepare(`UPDATE messages SET unread = 0 WHERE unread = 1`);
    this._markOne = db.prepare(`UPDATE messages SET unread = 0 WHERE id = ? AND unread = 1`);
    this._markCall = db.prepare(
      `UPDATE messages SET unread = 0 WHERE call_id = ? AND unread = 1`);
    this._unreadCalls = db.prepare(
      `SELECT id, sender, call_id FROM messages
       WHERE unread = 1 AND kind = 'missed-call' AND call_id IS NOT NULL`);
    this._getSetting = db.prepare(`SELECT value FROM settings WHERE key = ?`);
    this._setSetting = db.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`);

    // ---- phone book
    this._contactUpsert = db.prepare(
      `INSERT INTO contacts (key, name, number, digits, photo, synced, ts)
       VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         name = excluded.name, number = excluded.number, digits = excluded.digits,
         photo = COALESCE(excluded.photo, contacts.photo),
         synced = 1, ts = excluded.ts`);
    this._contactKeys = db.prepare(`SELECT key FROM contacts WHERE synced = 1`);
    this._contactDelete = db.prepare(`DELETE FROM contacts WHERE key = ?`);
    this._contactByKey = db.prepare(`SELECT * FROM contacts WHERE key = ?`);
    this._book = db.prepare(
      `SELECT * FROM contacts WHERE synced = 1 ORDER BY name COLLATE NOCASE, number`);
    this._strip = db.prepare(
      `SELECT * FROM contacts WHERE sort IS NOT NULL ORDER BY sort, name COLLATE NOCASE`);
    this._pin = db.prepare(
      `UPDATE contacts SET sort = (SELECT COALESCE(MAX(sort), 0) + 1 FROM contacts) WHERE key = ?`);
    this._unpin = db.prepare(`UPDATE contacts SET sort = NULL WHERE key = ?`);
    this._setSort = db.prepare(`UPDATE contacts SET sort = ? WHERE key = ?`);
    this._photoByName = db.prepare(
      `SELECT photo FROM contacts WHERE photo IS NOT NULL AND name = ? COLLATE NOCASE LIMIT 1`);
    this._photoByNumber = db.prepare(
      `SELECT photo FROM contacts WHERE photo IS NOT NULL AND digits = ? AND digits <> '' LIMIT 1`);
    this._contactByNumber = db.prepare(
      `SELECT * FROM contacts WHERE digits = ? AND digits <> '' ORDER BY synced DESC LIMIT 1`);
    this._contactByName = db.prepare(
      `SELECT * FROM contacts WHERE name = ? COLLATE NOCASE LIMIT 1`);
  }

  add({ sender, text, avatar = null, kind = "sms", ts = null, callId = null }) {
    const call = callId == null || callId === "" ? null : Number(callId);
    if (kind === "missed-call" && call != null && Number.isFinite(call)) {
      const seen = this._byCallId.get(call);
      if (seen) return { ...toMsg(seen), duplicate: true };
    }
    const token = kind === "sms" ? extractToken(text) : null;
    const when = Number.isFinite(Number(ts)) && Number(ts) > 0 ? Number(ts) : Date.now();
    const res = this._insert.run(
      sender, text || "", avatar, kind,
      token ? token.display : null, token ? token.code : null, when,
      call != null && Number.isFinite(call) ? call : null);
    return toMsg(this._byId.get(Number(res.lastInsertRowid)));
  }

  get unreadCount() {
    return this._count.get().n;
  }

  get messages() {
    return this._all.all().map(toMsg);
  }

  unread() {
    return this._unread.all().map(toMsg);
  }

  // one entry per sender, newest first — seeding the strip, and the fallback
  contacts(limit = 8) {
    const seen = new Set();
    const out = [];
    for (const r of this._all.all()) {
      if (seen.has(r.sender)) continue;
      seen.add(r.sender);
      out.push({ sender: r.sender, avatar: r.avatar || this.photoFor(r.sender) });
      if (out.length >= limit) break;
    }
    return out;
  }

  // ---------------------------------------------------------------- phone book

  /** Replace the synced phone book. Pins and cached photos survive a re-sync. */
  syncContacts(list) {
    const now = Date.now();
    const keep = new Set();
    for (const c of list) {
      const key = String(c.key || c.number || c.name || "").trim();
      if (!key) continue;
      keep.add(key);
      this._contactUpsert.run(key, c.name || c.number || key, c.number || "",
        lastNine(c.number || key), c.photo || null, now);
    }
    const removed = [];
    for (const row of this._contactKeys.all()) {
      if (keep.has(row.key)) continue;
      this._contactDelete.run(row.key);
      removed.push(row.key);
    }
    return { count: keep.size, removed };
  }

  phonebook() {
    return this._book.all().map(toContact);
  }

  strip() {
    return this._strip.all().map(toContact);
  }

  getContact(key) {
    return toContact(this._contactByKey.get(String(key)));
  }

  pin(key) {
    if (!this._contactByKey.get(String(key))) return false;
    this._pin.run(String(key));
    return true;
  }

  unpin(key) {
    return this._unpin.run(String(key)).changes > 0;
  }

  /** The strip's order, exactly as the desktop drew it. */
  reorderStrip(keys) {
    keys.map(String).forEach((key, i) => this._setSort.run(i, key));
    return this.strip();
  }

  /** The phone-book photo for a message sender, by name or by number. */
  photoFor(sender) {
    const name = String(sender || "").trim();
    if (!name) return null;
    const byName = this._photoByName.get(name);
    if (byName && byName.photo) return byName.photo;
    const digits = lastNine(name);
    if (digits.length >= 7) {
      const byNumber = this._photoByNumber.get(digits);
      if (byNumber && byNumber.photo) return byNumber.photo;
    }
    return null;
  }

  findContact(sender) {
    const name = String(sender || "").trim();
    if (!name) return null;
    const direct = this._contactByKey.get(name);
    if (direct) return toContact(direct);
    const digits = lastNine(name);
    if (digits.length >= 7) {
      const row = this._contactByNumber.get(digits);
      if (row) return toContact(row);
    }
    return toContact(this._contactByName.get(name));
  }

  clear() {
    const total = this.db.prepare("SELECT COUNT(*) AS n FROM messages").get().n;
    this.db.exec("DELETE FROM messages");
    return total;
  }

  markAllRead() {
    const n = this.unreadCount;
    this._markAll.run();
    return n;
  }

  markRead(id) {
    return this._markOne.run(Number(id)).changes > 0;
  }

  /** Unread missed calls that came from the phone's call log, for dismissing there too. */
  unreadCalls() {
    return this._unreadCalls.all().map((r) => ({
      id: r.id,
      sender: r.sender,
      callId: r.call_id,
    }));
  }

  /**
   * The phone acknowledged these CallLog entries, so it no longer shows them as missed:
   * drop their unread flag here too. Unknown ids are ignored — the app only mirrors.
   */
  markCallsRead(callIds) {
    let n = 0;
    for (const id of callIds || []) {
      const call = Number(id);
      if (!Number.isFinite(call)) continue;
      n += this._markCall.run(call).changes;
    }
    return n;
  }

  get(id) {
    return toMsg(this._byId.get(Number(id)));
  }

  setting(key, fallback = null) {
    const row = this._getSetting.get(key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this._setSetting.run(key, String(value));
  }

  snapshot(filter = "unread", muted = false) {
    const rows = (filter === "all" ? this.messages : this.unread()).map((m) => {
      const contact = this.findContact(m.sender);
      const number = contact && contact.number ? contact.number
        : /^[+\d][\d\s().-]*$/.test(String(m.sender || "").trim()) ? m.sender : "";
      return {
        id: m.id,
        // show the phone-book name when the message arrived from a number we know
        sender: contact ? contact.name : m.sender,
        number,
        text: m.text,
        avatar: m.avatar || this.photoFor(m.sender),
        kind: m.kind,
        unread: m.unread,
        code: m.code ? m.code.display : null,
        time: new Date(m.ts).toTimeString().slice(0, 5),
      };
    });
    return {
      messages: rows,
      unread: this.unreadCount,
      muted,
      filter,
      contacts: this.strip(),
      seeded: this.setting("strip_seeded") === "1",
    };
  }
}

module.exports = { Store };
