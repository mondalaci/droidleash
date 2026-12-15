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
});

class Store {
  constructor(db) {
    this.db = db;
    this._insert = db.prepare(
      `INSERT INTO messages (sender, text, avatar, kind, code, code_raw, ts, unread)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`);
    this._byId = db.prepare(`SELECT * FROM messages WHERE id = ?`);
    this._all = db.prepare(`SELECT * FROM messages ORDER BY ts DESC, id DESC`);
    this._unread = db.prepare(`SELECT * FROM messages WHERE unread = 1 ORDER BY ts DESC, id DESC`);
    this._count = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE unread = 1`);
    this._markAll = db.prepare(`UPDATE messages SET unread = 0 WHERE unread = 1`);
    this._markOne = db.prepare(`UPDATE messages SET unread = 0 WHERE id = ? AND unread = 1`);
    this._getSetting = db.prepare(`SELECT value FROM settings WHERE key = ?`);
    this._setSetting = db.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  }

  add({ sender, text, avatar = null, kind = "sms" }) {
    const token = kind === "sms" ? extractToken(text) : null;
    const res = this._insert.run(
      sender, text || "", avatar, kind,
      token ? token.display : null, token ? token.code : null, Date.now());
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
    const rows = (filter === "all" ? this.messages : this.unread()).map((m) => ({
      id: m.id,
      sender: m.sender,
      text: m.text,
      avatar: m.avatar,
      kind: m.kind,
      unread: m.unread,
      code: m.code ? m.code.display : null,
      time: new Date(m.ts).toTimeString().slice(0, 5),
    }));
    return { messages: rows, unread: this.unreadCount, muted, filter };
  }
}

module.exports = { Store };
