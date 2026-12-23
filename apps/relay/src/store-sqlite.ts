// The relay's store as one SQLite file (Node's built-in node:sqlite). Node only: imported by the hosts (host.ts) and tests, never by handler.ts.
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LedgerTx, RelayStore } from './store';

/** raised when the tables change; a file of another version is refused, so two versions of the app never collect on two schedules from one file */
const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS clock (id INTEGER PRIMARY KEY CHECK (id = 1), seen_at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS jobs (key TEXT PRIMARY KEY, source TEXT NOT NULL, attempt_at INTEGER NOT NULL, success_at INTEGER NOT NULL, next_at INTEGER NOT NULL, failures INTEGER NOT NULL, error TEXT) STRICT;
CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, held_until INTEGER NOT NULL, busy_until INTEGER NOT NULL, claim TEXT NOT NULL, failures INTEGER NOT NULL, refusals INTEGER NOT NULL, error TEXT) STRICT;
CREATE TABLE IF NOT EXISTS attempts (source TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS attempts_by_source ON attempts (source, at);
CREATE TABLE IF NOT EXISTS answers (key TEXT PRIMARY KEY, content_type TEXT NOT NULL, stored_at INTEGER NOT NULL, body BLOB NOT NULL) STRICT;
`;

/** The default file: in the user's home and not in the checkout, so every host, dev server and worktree on this machine shares one copy and one schedule. */
export const defaultStorePath = (dataDir?: string): string => join(dataDir || join(homedir(), '.eyesinorbit'), 'relay.sqlite');

export interface SqliteStoreOptions {
  /** false only in tests: commits then do not wait for the disk */
  durable?: boolean;
}

/** Opens (and creates) the file; throws when it cannot be opened or written. */
export function openSqliteStore(path: string, opts: SqliteStoreOptions = {}): RelayStore {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL;');
    // FULL: a claim is on the disk before its request is sent, also when the machine loses power
    db.exec(`PRAGMA synchronous = ${opts.durable === false ? 'OFF' : 'FULL'}`);
    db.exec('BEGIN IMMEDIATE');
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
    if (version !== 0 && version !== SCHEMA_VERSION) throw new Error(`the file has version ${version}, this program needs ${SCHEMA_VERSION}`);
    db.exec(SCHEMA);
    if (version === 0) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (e) {
    db.close();
    throw e;
  }

  const q = {
    lease: db.prepare('SELECT owner, expires_at FROM lease'),
    setLease: db.prepare('INSERT OR REPLACE INTO lease VALUES (1, ?, ?)'),
    dropLease: db.prepare('DELETE FROM lease WHERE owner = ?'),
    seen: db.prepare('SELECT seen_at FROM clock'),
    setSeen: db.prepare('INSERT OR REPLACE INTO clock VALUES (1, ?)'),
    jobs: db.prepare('SELECT * FROM jobs WHERE source = ?'),
    putJob: db.prepare('INSERT OR REPLACE INTO jobs (key, source, attempt_at, success_at, next_at, failures, error) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    source: db.prepare('SELECT * FROM sources WHERE id = ?'),
    putSource: db.prepare('INSERT OR REPLACE INTO sources (id, held_until, busy_until, claim, failures, refusals, error) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    attempts: db.prepare('SELECT at FROM attempts WHERE source = ? AND at > ? ORDER BY at'),
    addAttempt: db.prepare('INSERT INTO attempts (source, key, at) VALUES (?, ?, ?)'),
    dropAttempts: db.prepare('DELETE FROM attempts WHERE at < ?'),
    putAnswer: db.prepare('INSERT OR REPLACE INTO answers (key, content_type, stored_at, body) VALUES (?, ?, ?, ?)'),
    answer: db.prepare('SELECT content_type, stored_at, body FROM answers WHERE key = ?'),
    stored: db.prepare('SELECT content_type, stored_at FROM answers WHERE key = ?'),
    storedTimes: db.prepare('SELECT key, stored_at FROM answers'),
    next: db.prepare('SELECT max(coalesce((SELECT next_at FROM jobs WHERE key = ?), 0), coalesce((SELECT held_until FROM sources WHERE id = ?), 0)) AS t'),
    // 0 means "never" and stays 0
    shift: [
      'UPDATE jobs SET attempt_at = attempt_at + ?1, next_at = next_at + ?1, success_at = CASE success_at WHEN 0 THEN 0 ELSE success_at + ?1 END',
      'UPDATE sources SET held_until = CASE held_until WHEN 0 THEN 0 ELSE held_until + ?1 END, busy_until = busy_until + ?1',
      'UPDATE attempts SET at = at + ?1',
    ].map((sql) => db.prepare(sql)),
  };

  const tx: LedgerTx = {
    lease() {
      const r = q.lease.get();
      return r && { owner: String(r.owner), expiresAt: Number(r.expires_at) };
    },
    setLease: (l) => void q.setLease.run(l.owner, l.expiresAt),
    dropLease: (owner) => void q.dropLease.run(owner),
    seenAt: () => Number(q.seen.get()?.seen_at ?? 0),
    setSeenAt: (t) => void q.setSeen.run(t),
    jobs: (source) => new Map(q.jobs.all(source).map((r) => [String(r.key), {
      attemptAt: Number(r.attempt_at), successAt: Number(r.success_at), nextAt: Number(r.next_at), failures: Number(r.failures), error: r.error as string | null,
    }])),
    putJob: (source, key, r) => void q.putJob.run(key, source, r.attemptAt, r.successAt, r.nextAt, r.failures, r.error),
    source(id) {
      const r = q.source.get(id);
      return r && {
        heldUntil: Number(r.held_until), busyUntil: Number(r.busy_until), claim: String(r.claim), failures: Number(r.failures), refusals: Number(r.refusals), error: r.error as string | null,
      };
    },
    putSource: (id, r) => void q.putSource.run(id, r.heldUntil, r.busyUntil, r.claim, r.failures, r.refusals, r.error),
    attempts: (source, after) => q.attempts.all(source, after).map((r) => Number(r.at)),
    addAttempt: (source, key, at) => void q.addAttempt.run(source, key, at),
    dropAttempts: (before) => void q.dropAttempts.run(before),
    putAnswer: (key, a) => void q.putAnswer.run(key, a.contentType, a.storedAt, a.body),
    storedTimes: () => new Map(q.storedTimes.all().map((r) => [String(r.key), Number(r.stored_at)])),
    shift: (ms) => q.shift.forEach((s) => s.run(ms)),
  };

  return {
    read(source, key) {
      const r = q.stored.get(key);
      return { nextAt: Number(q.next.get(key, source)!.t), leaseUntil: Number(q.lease.get()?.expires_at ?? 0), ...(r ? { storedAt: Number(r.stored_at), contentType: String(r.content_type) } : {}) };
    },
    load(key) {
      const r = q.answer.get(key);
      return r && { contentType: String(r.content_type), storedAt: Number(r.stored_at), body: r.body as Uint8Array };
    },
    transact(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = fn(tx);
        db.exec('COMMIT');
        return out;
      } catch (e) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* a failed COMMIT may have ended the transaction already */
        }
        throw e;
      }
    },
    close: () => db.close(),
  };
}
