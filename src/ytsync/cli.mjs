import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { acquireRoundLock } from '../daemon/round-lock.mjs';
import { loadYtSyncConfig } from './config.mjs';
import { ensureYtSyncTables } from './store.mjs';
import { isBvid, makeBiliSource } from './bili-source.mjs';
import { scanLedger } from './ledger.mjs';
import { packOne } from './pack.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const dataDir = path.join(repo, 'data');

async function main([command, bvid, flag, out, ...rest]) {
  if (command !== 'pack' || !isBvid(bvid) || rest.length || (flag !== undefined && (flag !== '--out' || !out))) {
    console.error('用法：node src/ytsync/cli.mjs pack <BV> [--out <目录>]');
    return 2;
  }
  const configFile = path.join(repo, 'config.json');
  const config = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
  const cfg = loadYtSyncConfig(config);
  const target = out ?? config.rootPath;
  if (!target) throw new Error('请通过 --out 或 config.json 的 rootPath 指定上传包目录');
  const rootPath = path.resolve(target.replace(/^~(?=\/|$)/, os.homedir()));
  const lock = acquireRoundLock(path.join(dataDir, 'ytsync.lock'));
  if (!lock) throw new Error('已有 ytsync 正在运行');
  let db;
  try {
    db = new DatabaseSync(out ? ':memory:' : path.join(dataDir, 'ops.db'));
    db.exec('PRAGMA busy_timeout=5000');
    ensureYtSyncTables(db);
    const ledger = await scanLedger(cfg.ledgerDirs);
    const result = await packOne(bvid, { db, cfg, rootPath, source: makeBiliSource(), ledger });
    console.log(JSON.stringify({ bvid, ...result }, null, 2));
    return ['packed', 'short', 'ledger-published'].includes(result.status) ? 0 : 1;
  } finally {
    db?.close();
    lock.release();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
