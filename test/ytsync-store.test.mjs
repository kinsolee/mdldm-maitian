import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { DEFAULTS, loadYtSyncConfig } from '../src/ytsync/config.mjs';
import { ensureYtSyncTables, getRow, insertRow, listRows, NEVER_AUTO, RETRYABLE, transition } from '../src/ytsync/store.mjs';

test('配置缺段使用默认值，覆盖项校验且冻结', () => {
  const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(loadYtSyncConfig(example), DEFAULTS);
  const dirs = ['/mnt/notes'];
  const cfg = loadYtSyncConfig({ youtubeSync: { visibility: 'PUBLIC', since: '2028-02-29', ledgerDirs: dirs } });
  dirs.push('/mnt/other');
  assert.deepEqual(cfg.ledgerDirs, ['/mnt/notes']);
  assert.equal(cfg.visibility, 'PUBLIC');
  assert.ok(Object.isFrozen(cfg) && Object.isFrozen(cfg.ledgerDirs));
  assert.equal(cfg.upload, false);
  for (const [key, value] of Object.entries({
    upload: 'false', visibility: 'unlisted', madeForKids: true, minSeconds: 0, since: '2026-02-29',
    maxPerRun: 1.5, biliUid: 478358005, ledgerDirs: [''], captionLanguage: '', videoLanguage: null,
    descFooter: 0, packDirPattern: '../{bvid}',
  })) assert.throws(() => loadYtSyncConfig({ youtubeSync: { [key]: value } }), new RegExp(key));
});

test('旧 yt_sync 表原地补 Studio 视频 ID，保留 filled 行', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureYtSyncTables(db);
    insertRow(db, { bvid: 'BV0000000001', uid: '12', status: 'filled' });
    db.exec('ALTER TABLE yt_sync DROP COLUMN studioVideoId');
    ensureYtSyncTables(db);
    const row = getRow(db, 'BV0000000001');
    assert.equal(row.status, 'filled');
    assert.equal(row.studioVideoId, null);
    ensureYtSyncTables(db);
  } finally {
    db.close();
  }
});

test('建表和写入幂等，状态与日志在同一事务中', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureYtSyncTables(db);
    ensureYtSyncTables(db);
    const row = { bvid: 'BV0000000001', uid: '12', status: 'packed', dimension: { width: 10, height: 5 } };
    assert.equal(insertRow(db, row), true);
    assert.equal(insertRow(db, { ...row, status: 'short' }), false);
    assert.equal(JSON.parse(getRow(db, row.bvid).dimension).width, 10);
    assert.equal(listRows(db, { status: 'packed' }).length, 1);
    assert.equal(transition(db, row.bvid, ['no-subtitle'], 'uploading'), false);
    assert.equal(transition(db, row.bvid, [], 'uploading'), false);
    assert.equal(transition(db, row.bvid, ['packed'], 'uploading', { attempts: 1 }, '认领'), true);
    const entries = db.prepare('SELECT action, fromStatus, toStatus, detail FROM yt_sync_log ORDER BY id').all();
    assert.deepEqual(entries.map((r) => [...Object.values(r)]), [
      ['insert', null, 'packed', ''], ['transition', 'packed', 'uploading', '认领'],
    ]);
    db.exec("CREATE TRIGGER block_log BEFORE INSERT ON yt_sync_log BEGIN SELECT RAISE(ABORT, 'log failed'); END");
    assert.throws(() => transition(db, row.bvid, ['uploading'], 'filled'), /log failed/);
    assert.equal(getRow(db, row.bvid).status, 'uploading');
    assert.deepEqual(RETRYABLE, ['no-subtitle', 'pack-failed']);
    assert.ok(['uploading', 'filled', 'failed-unknown'].every((status) => NEVER_AUTO.includes(status)));
  } finally {
    db.close();
  }
});

test('两个 SQLite 连接同时认领 packed，只有一个迁移成功', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytsync-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ops.db');
  const bvid = 'BV0000000001';
  const db = new DatabaseSync(file);
  try {
    ensureYtSyncTables(db);
    insertRow(db, { bvid, uid: '12', status: 'packed' });
    const barrier = new Int32Array(new SharedArrayBuffer(4));
    const moduleUrl = new URL('../src/ytsync/store.mjs', import.meta.url).href;
    const run = () => new Promise((resolve, reject) => {
      const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const { DatabaseSync } = require('node:sqlite');
        (async () => {
          const { transition } = await import(workerData.moduleUrl);
          const db = new DatabaseSync(workerData.file);
          db.exec('PRAGMA busy_timeout=5000');
          if (Atomics.add(workerData.barrier, 0, 1) === 0) Atomics.wait(workerData.barrier, 0, 1, 5000);
          else Atomics.notify(workerData.barrier, 0);
          const won = transition(db, workerData.bvid, ['packed'], 'uploading');
          db.close();
          parentPort.postMessage(won);
        })().catch(e => { throw e; });
      `, { eval: true, workerData: { moduleUrl, file, bvid, barrier } });
      worker.on('message', resolve);
      worker.on('error', reject);
    });
    assert.deepEqual((await Promise.all([run(), run()])).sort(), [false, true]);
    assert.equal(getRow(db, bvid).status, 'uploading');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM yt_sync_log WHERE action = 'transition'").get().n, 1);
  } finally {
    db.close();
  }
});
