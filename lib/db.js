// SQLite (built into Node, no native build) for messages and settings.

const { DatabaseSync } = require("node:sqlite");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  sender   TEXT    NOT NULL,
  text     TEXT    NOT NULL DEFAULT '',
  avatar   TEXT,
  kind     TEXT    NOT NULL DEFAULT 'sms',   -- sms | missed-call
  code     TEXT,
  code_raw TEXT,
  ts       INTEGER NOT NULL,
  unread   INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS messages_ts ON messages (ts DESC);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS contacts (
  key    TEXT PRIMARY KEY,   -- normalized phone number, or the name when there is none
  name   TEXT    NOT NULL,
  number TEXT    NOT NULL DEFAULT '',
  digits TEXT    NOT NULL DEFAULT '',  -- last nine digits of the number, for matching
  photo  TEXT,               -- cached avatar file on this machine
  sort   INTEGER,            -- position in the quick-call strip; NULL = not pinned
  synced INTEGER NOT NULL DEFAULT 0,
  ts     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS contacts_sort ON contacts (sort);
CREATE INDEX IF NOT EXISTS contacts_digits ON contacts (digits);
`;

function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  return db;
}

module.exports = { openDb };
