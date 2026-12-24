import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { DATA, ensureDir } from "./util.ts";

const SCHEMA = 5;
export let db: Database;
export function openDb(path = join(ensureDir(DATA), "baton.db")) {
  db = new Database(path, { create: true });
  if (path !== ":memory:")
    try {
      chmodSync(path, 0o600);
    } catch {}
  db.run("PRAGMA journal_mode=WAL");
  db.run("PRAGMA synchronous=NORMAL");
  db.run("PRAGMA busy_timeout=4000");
  db.run("PRAGMA temp_store=MEMORY");
  const v = (db.query("PRAGMA user_version").get() as any).user_version as number;
  // The index is derived data: on a schema change it is rebuilt from the provider files. Baton's own tables are kept.
  if (v && v !== SCHEMA) for (const t of ["sessions", "files", "usage", "fts", "ftsmap", "seen"]) db.run(`DROP TABLE IF EXISTS ${t}`);
  db.run(`CREATE TABLE IF NOT EXISTS sessions(
    uid TEXT PRIMARY KEY, account TEXT NOT NULL, id TEXT NOT NULL, cwd TEXT, title TEXT, titleRank INTEGER DEFAULT 0, preview TEXT, firstPrompt TEXT,
    model TEXT, effort TEXT, access TEXT, created INTEGER, updated INTEGER, turns INTEGER DEFAULT 0, tools INTEGER DEFAULT 0,
    tokIn INTEGER DEFAULT 0, tokOut INTEGER DEFAULT 0, tokCacheR INTEGER DEFAULT 0, tokCacheW INTEGER DEFAULT 0, cost REAL, ctxUsed INTEGER DEFAULT 0, ctxMax INTEGER DEFAULT 0,
    origin TEXT, parent TEXT, path TEXT, branch TEXT, sig TEXT, timers TEXT)`);
  db.run("CREATE INDEX IF NOT EXISTS s_updated ON sessions(updated DESC)");
  db.run(
    "CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, uid TEXT, sub INTEGER, size INTEGER, mtime INTEGER, offset INTEGER, state TEXT)",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS usage(src TEXT, uid TEXT, day TEXT, model TEXT, tin INTEGER, tout INTEGER, tcr INTEGER, tcw INTEGER, cost REAL, msgs INTEGER, PRIMARY KEY(src, day, model)) WITHOUT ROWID",
  );
  db.run("CREATE INDEX IF NOT EXISTS u_uid ON usage(uid)");
  // Which file an answer was counted for. Branched and moved conversations carry copies of the same answers.
  db.run("CREATE TABLE IF NOT EXISTS seen(mid TEXT PRIMARY KEY, src TEXT) WITHOUT ROWID");
  db.run("CREATE INDEX IF NOT EXISTS n_src ON seen(src)");
  db.run("CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(text, tokenize='unicode61 remove_diacritics 2')");
  db.run("CREATE TABLE IF NOT EXISTS ftsmap(rowid INTEGER PRIMARY KEY, uid TEXT, item TEXT, role TEXT, ts INTEGER)");
  db.run("CREATE INDEX IF NOT EXISTS f_uid ON ftsmap(uid)");
  // Baton's own data
  db.run(
    "CREATE TABLE IF NOT EXISTS meta(uid TEXT PRIMARY KEY, pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, readAt INTEGER DEFAULT 0, title TEXT, note TEXT, conf TEXT)",
  );
  db.run("CREATE TABLE IF NOT EXISTS links(id TEXT PRIMARY KEY, kind TEXT, a TEXT, b TEXT, at INTEGER, data TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS ensembles(id TEXT PRIMARY KEY, at INTEGER, data TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS triggers(id TEXT PRIMARY KEY, at INTEGER, state TEXT, data TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)");
  // What is connected (without any login), and what agents did there.
  db.run("CREATE TABLE IF NOT EXISTS connections(id TEXT PRIMARY KEY, at INTEGER, data TEXT)");
  db.run(
    "CREATE TABLE IF NOT EXISTS connlog(id INTEGER PRIMARY KEY, at INTEGER, conn TEXT, part TEXT, tool TEXT, look INTEGER, uid TEXT, account TEXT, state TEXT, ms INTEGER, what TEXT)",
  );
  db.run("CREATE INDEX IF NOT EXISTS c_conn ON connlog(conn, id)");
  db.run(`PRAGMA user_version=${SCHEMA}`);
  return db;
}
export const kv = {
  get<T = any>(k: string): T | null {
    const r = db.query("SELECT v FROM kv WHERE k=?").get(k) as any;
    return r ? JSON.parse(r.v) : null;
  },
  set(k: string, v: unknown) {
    db.query("INSERT INTO kv VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, JSON.stringify(v));
  },
};
/** Replace or append the searchable text of one session. */
export const fts = {
  add(uid: string, item: string, role: string, ts: number, text: string) {
    if (!text.trim()) return;
    const r = db.query("INSERT INTO fts(text) VALUES(?)").run(text.length > 24000 ? text.slice(0, 24000) : text);
    db.query("INSERT INTO ftsmap VALUES(?,?,?,?,?)").run(Number(r.lastInsertRowid), uid, item, role, ts);
  },
  clear(uid: string) {
    db.query("DELETE FROM fts WHERE rowid IN (SELECT rowid FROM ftsmap WHERE uid=?)").run(uid);
    db.query("DELETE FROM ftsmap WHERE uid=?").run(uid);
  },
};
