export const RETRYABLE = Object.freeze(['no-subtitle', 'pack-failed']);
export const NEVER_AUTO = Object.freeze(['uploading', 'filled', 'failed-unknown', 'uploaded', 'exists']);

export function ensureYtSyncTables(db) {
  transaction(db, () => {
    db.exec(`
CREATE TABLE IF NOT EXISTS yt_sync (
  bvid TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  title TEXT, postTime TEXT, durationSec INTEGER, dimension TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'short', 'ledger-published', 'no-subtitle', 'pack-failed', 'packed',
    'uploading', 'filled', 'uploaded', 'exists', 'failed-unknown')),
  reason TEXT, packDir TEXT, ledgerPath TEXT,
  ytTitle TEXT, ytUrl TEXT, visibility TEXT, studioVideoId TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS yt_sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, bvid TEXT NOT NULL,
  action TEXT NOT NULL, fromStatus TEXT, toStatus TEXT, detail TEXT
);`);
    if (!db.prepare('PRAGMA table_info(yt_sync)').all().some(({ name }) => name === 'studioVideoId')) {
      db.exec('ALTER TABLE yt_sync ADD COLUMN studioVideoId TEXT');
    }
  });
}

const fields = ['title', 'postTime', 'durationSec', 'dimension', 'reason', 'packDir', 'ledgerPath', 'ytTitle', 'ytUrl', 'visibility', 'studioVideoId', 'attempts'];
const value = (key, val) => key === 'dimension' && val != null && typeof val !== 'string' ? JSON.stringify(val) : val ?? null;
const slots = (keys) => keys.map(() => '?').join(', ');

export function getRow(db, bvid) {
  return db.prepare('SELECT * FROM yt_sync WHERE bvid = ?').get(bvid);
}

export function listRows(db, { status } = {}) {
  return status == null
    ? db.prepare('SELECT * FROM yt_sync ORDER BY postTime, bvid').all()
    : db.prepare('SELECT * FROM yt_sync WHERE status = ? ORDER BY postTime, bvid').all(status);
}

function transaction(db, run) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function record(db, ts, bvid, action, from, to, detail) {
  db.prepare('INSERT INTO yt_sync_log (ts, bvid, action, fromStatus, toStatus, detail) VALUES (?, ?, ?, ?, ?, ?)')
    .run(ts, bvid, action, from, to, typeof detail === 'string' ? detail : JSON.stringify(detail));
}

export function insertRow(db, row) {
  const keys = ['bvid', 'uid', 'status', ...fields, 'createdAt', 'updatedAt'];
  const createdAt = row.createdAt ?? new Date().toISOString();
  const updatedAt = row.updatedAt ?? createdAt;
  const vals = { ...row, attempts: row.attempts ?? 0, createdAt, updatedAt };
  return transaction(db, () => {
    const inserted = db.prepare(`INSERT OR IGNORE INTO yt_sync (${keys.join(', ')}) VALUES (${slots(keys)})`)
      .run(...keys.map((key) => value(key, vals[key]))).changes === 1;
    if (inserted) record(db, updatedAt, row.bvid, 'insert', null, row.status, row.reason ?? '');
    return inserted;
  });
}

export function transition(db, bvid, from, to, patch = {}, detail = '') {
  if (!Array.isArray(from)) throw new Error('from 必须是状态数组');
  if (!from.length) return false;
  const keys = Object.keys(patch).filter((key) => key !== 'updatedAt');
  if (keys.some((key) => !fields.includes(key))) throw new Error('yt_sync patch 含未知字段');
  const updatedAt = patch.updatedAt ?? new Date().toISOString();
  const sets = ['status = ?', 'updatedAt = ?', ...keys.map((key) => `${key} = ?`)];
  return transaction(db, () => {
    const current = getRow(db, bvid);
    const result = db.prepare(`UPDATE yt_sync SET ${sets.join(', ')} WHERE bvid = ? AND status IN (${slots(from)})`)
      .run(to, updatedAt, ...keys.map((key) => value(key, patch[key])), bvid, ...from);
    if (result.changes !== 1) return false;
    record(db, updatedAt, bvid, 'transition', current.status, to, detail);
    return true;
  });
}
