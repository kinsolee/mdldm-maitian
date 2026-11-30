import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function legacyOwnerIsAlive(file) {
  let pid;
  try {
    ({ pid } = JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('无法识别旧版 ytsync 锁的持有进程');
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    if (err.code === 'EPERM') return true;
    throw err;
  }
}

export function acquireYtSyncLock(file) {
  if (legacyOwnerIsAlive(file)) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 独立数据库的写锁由 OS 持有，进程退出后释放，持有期间没有过期时间。
  const db = new DatabaseSync(`${file}.sqlite`);
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (err) {
    db.close();
    if (err.errcode === 5) return null; // SQLITE_BUSY
    throw err;
  }
  return { release: () => db.close() };
}
