// Etat durable. Une conversation doit avoir une issue persistante (publiee,
// exclue, quarantinee ou en erreur) qui survit a un crash au milieu d'un run.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { DB_PATH, STATE_DIR } from "./config.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
  identity            TEXT PRIMARY KEY,   -- chatgpt-web:<account>:<conversation_id>
  conversation_id     TEXT NOT NULL,
  account             TEXT NOT NULL DEFAULT '',
  project_id          TEXT NOT NULL DEFAULT '',
  title               TEXT NOT NULL DEFAULT '',
  remote_created_at   TEXT NOT NULL DEFAULT '',
  remote_updated_at   TEXT NOT NULL DEFAULT '',
  content_hash        TEXT NOT NULL DEFAULT '',
  structural          TEXT NOT NULL DEFAULT '',   -- NORMAL_CONFIRMED|SCHEDULED_CONFIRMED|ORIGIN_UNKNOWN
  structural_version  TEXT NOT NULL DEFAULT '',
  classification      TEXT NOT NULL DEFAULT '',   -- INCLUDE|EXCLUDE_*|QUARANTINE
  classification_version TEXT NOT NULL DEFAULT '',
  publication_state   TEXT NOT NULL DEFAULT 'COLLECTED',
  vault_path          TEXT NOT NULL DEFAULT '',
  spool_id            TEXT NOT NULL DEFAULT '',
  retry_count         INTEGER NOT NULL DEFAULT 0,
  last_error          TEXT NOT NULL DEFAULT '',
  last_seen           TEXT NOT NULL DEFAULT '',
  last_successful_sync TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_pub ON conversations (publication_state);
CREATE INDEX IF NOT EXISTS idx_seen ON conversations (last_seen);

CREATE TABLE IF NOT EXISTS runs (
  run_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  TEXT NOT NULL,
  ended_at    TEXT NOT NULL DEFAULT '',
  mode        TEXT NOT NULL DEFAULT 'incremental',
  outcome     TEXT NOT NULL DEFAULT 'running',
  stats_json  TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS kv (cle TEXT PRIMARY KEY, valeur TEXT NOT NULL);
`;

let _db = null;

export function db() {
  if (_db) return _db;
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  _db = new DatabaseSync(DB_PATH);
  _db.exec("PRAGMA journal_mode=WAL");
  _db.exec("PRAGMA synchronous=FULL");
  _db.exec(SCHEMA);
  return _db;
}

export function kvGet(cle, fallback = null) {
  const row = db().prepare("SELECT valeur FROM kv WHERE cle=?").get(cle);
  return row ? row.valeur : fallback;
}

export function kvSet(cle, valeur) {
  db().prepare(
    "INSERT INTO kv (cle,valeur) VALUES (?,?) ON CONFLICT(cle) DO UPDATE SET valeur=excluded.valeur",
  ).run(cle, String(valeur));
}

export function getConversation(identity) {
  return db().prepare("SELECT * FROM conversations WHERE identity=?").get(identity) || null;
}

export function upsertConversation(row) {
  const cols = Object.keys(row);
  const placeholders = cols.map(() => "?").join(",");
  const updates = cols.filter((c) => c !== "identity").map((c) => `${c}=excluded.${c}`).join(",");
  db().prepare(
    `INSERT INTO conversations (${cols.join(",")}) VALUES (${placeholders})
     ON CONFLICT(identity) DO UPDATE SET ${updates}`,
  ).run(...cols.map((c) => row[c]));
}

export function setState(identity, publication_state, extra = {}) {
  const fields = { publication_state, ...extra };
  const sets = Object.keys(fields).map((k) => `${k}=?`).join(",");
  db().prepare(`UPDATE conversations SET ${sets} WHERE identity=?`)
    .run(...Object.values(fields), identity);
}

export function counters() {
  const rows = db().prepare(
    "SELECT classification, structural, publication_state, COUNT(*) n FROM conversations" +
    " GROUP BY classification, structural, publication_state",
  ).all();
  const out = {
    total: 0, imported: 0, excluded_archive: 0, excluded_temporary: 0,
    excluded_scheduled: 0, excluded_project: 0, excluded_relevance: 0,
    quarantined: 0, errors: 0, pending: 0,
  };
  for (const r of rows) {
    out.total += r.n;
    if (r.publication_state === "ACKED" || r.publication_state === "DELIVERED") out.imported += r.n;
    if (r.publication_state === "ERROR") out.errors += r.n;
    if (["COLLECTED", "FILTERED", "READY", "DELIVERY_PENDING"].includes(r.publication_state)) out.pending += r.n;
    switch (r.classification) {
      case "EXCLUDE_ARCHIVE": out.excluded_archive += r.n; break;
      case "EXCLUDE_TEMPORARY": out.excluded_temporary += r.n; break;
      case "EXCLUDE_SCHEDULED": out.excluded_scheduled += r.n; break;
      case "EXCLUDE_PROJECT": out.excluded_project += r.n; break;
      case "EXCLUDE_RELEVANCE": out.excluded_relevance += r.n; break;
      case "QUARANTINE": out.quarantined += r.n; break;
    }
  }
  return out;
}

export function dbPath() { return DB_PATH; }
export { path };
