import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { opsDbPath, ROOT } from '../ops/paths.mjs';
import { loadYtSyncConfig, requirePackSince } from './config.mjs';
import { acquireYtSyncLock } from './lock.mjs';
import { ensureYtSyncTables, getRow, listRows, transition } from './store.mjs';
import { isBvid, makeBiliSource } from './bili-source.mjs';
import { scanLedger } from './ledger.mjs';
import { packOne, scanAndPack } from './pack.mjs';
import { requireUploadEnabled, runOnce, submitFilled, uploadOne } from './upload.mjs';

const dataDir = path.join(ROOT, 'data');
const usage = `用法：node src/ytsync/cli.mjs <命令>
  scan
  pack <BV> [--out <根目录>]
  upload <BV> [--stop-before-submit]
  submit <BV>
  status [<BV>]
  reset <BV> --checked-studio   确认 Studio 无这条视频或草稿、且没有上传正在进行后使用
  probe [--out <截图目录>]
  run`;

const packOk = new Set(['packed', 'short', 'ledger-published']);
const uploadOk = new Set(['uploaded', 'exists', 'ledger-published']);
const resettable = ['uploading', 'filled', 'failed-unknown'];
const resolvePath = (p) => path.resolve(p.replace(/^~(?=\/|$)/, os.homedir()));
const print = (result) => console.log(JSON.stringify(result, null, 2));

function validArgs(command, args) {
  if (command === 'scan' || command === 'run') return args.length === 0;
  if (command === 'status') return args.length === 0 || (args.length === 1 && isBvid(args[0]));
  if (command === 'probe') return args.length === 0 || (args.length === 2 && args[0] === '--out' && !!args[1]);
  if (!isBvid(args[0])) return false;
  if (command === 'pack') return args.length === 1 || (args.length === 3 && args[1] === '--out' && !!args[2]);
  if (command === 'upload') return args.length === 1 || (args.length === 2 && args[1] === '--stop-before-submit');
  if (command === 'submit') return args.length === 1;
  return command === 'reset' && args.length === 2 && args[1] === '--checked-studio';
}

function status(bvid) {
  const empty = bvid ? null : [];
  const filename = opsDbPath();
  if (!fs.existsSync(filename)) return empty;
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='yt_sync'").get()) return empty;
    return bvid ? getRow(db, bvid) ?? null : listRows(db);
  } finally {
    db.close();
  }
}

function reset(db, bvid) {
  const row = getRow(db, bvid);
  if (!row?.packDir || !transition(db, bvid, resettable, 'packed', { reason: null, ytUrl: null, studioVideoId: null }, '人工确认 Studio 无该视频或草稿')) {
    throw new Error('只有带上传包的 uploading、filled 或 failed-unknown 记录可重置');
  }
  return { bvid, status: 'packed' };
}

async function main([command, ...args]) {
  if (!validArgs(command, args)) {
    console.error(usage);
    return 2;
  }
  const [bvid, flag, out] = args;
  if (command === 'status') {
    print(status(bvid));
    return 0;
  }

  const configFile = process.env.MAITIAN_CONFIG || path.join(ROOT, 'config.json');
  const config = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
  const cfg = loadYtSyncConfig(config);
  if (command === 'upload' || command === 'submit') requireUploadEnabled(cfg);
  if (['pack', 'scan', 'run'].includes(command)) requirePackSince(cfg);
  const target = command === 'pack' && out ? out : config.rootPath;
  const rootPath = target ? resolvePath(target) : undefined;
  if (!['reset', 'probe'].includes(command) && !rootPath) throw new Error('请设置 config.json 的 rootPath，或给 pack 传入 --out');

  const lock = acquireYtSyncLock(path.join(dataDir, 'ytsync.lock'));
  if (!lock) throw new Error('已有 ytsync 正在运行');
  let db;
  let drv;
  let live;
  let batchTimedOut = false;
  const onBatchTimeout = () => { batchTimedOut = true; };
  const notify = async (message) => (await import('../feishu.mjs')).notify(message);
  const loadUpload = async () => {
    if (live) return live;
    if (!config.rootPath || !path.isAbsolute(config.rootPath)) throw new Error('直连插件要求 config.json 的 rootPath 使用绝对路径');
    drv = await import('../driver.mjs');
    const { makeLiveCdp } = await import('./cdp-live.mjs');
    live = { drv, cdp: await makeLiveCdp(drv, config) };
    return live;
  };
  const printUpload = (result) => {
    if (batchTimedOut) fs.writeSync(1, JSON.stringify(result, null, 2) + '\n');
    else print(result);
  };

  try {
    if (command === 'probe') {
      if (!fs.existsSync(configFile)) throw new Error('probe 需要现有 config.json');
      drv = await import('../driver.mjs');
      const { probeStudio } = await import('./cdp-live.mjs');
      const archive = resolvePath(flag ?? path.join(dataDir, 'ytsync-probe', new Date().toISOString().replace(/[:.]/g, '-')));
      print(await probeStudio(drv, archive));
      return 0;
    }

    if (command !== 'pack' || !out) {
      db = new DatabaseSync(opsDbPath());
      db.exec('PRAGMA busy_timeout=5000');
      ensureYtSyncTables(db);
    }
    if (command === 'reset') {
      print(reset(db, bvid));
      return 0;
    }

    const deps = { db, cfg, rootPath };
    if (command === 'submit' || command === 'upload') {
      const expected = command === 'submit' ? 'filled' : 'packed';
      const row = getRow(db, bvid);
      if (row?.status !== expected) throw new Error(`${bvid} 的状态必须是 ${expected}，目前为 ${row?.status ?? '无记录'}`);
      const stopBeforeSubmit = flag === '--stop-before-submit';
      const run = command === 'submit' ? submitFilled : uploadOne;
      const result = await run(bvid, { ...deps, loadUpload, notify, onBatchTimeout, stopBeforeSubmit });
      printUpload({ bvid, ...result });
      return uploadOk.has(result.status) || (stopBeforeSubmit && result.reason === '按 --stop-before-submit 停在提交前') ? 0 : 1;
    }

    if (command !== 'pack' && !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='works'").get()) {
      throw new Error('ops.db 尚无 works 表，请先完成 B 站作品采集');
    }
    const packDeps = { ...deps, source: makeBiliSource(), ledger: await scanLedger(cfg.ledgerDirs) };
    if (command === 'pack') {
      const result = await packOne(bvid, packDeps);
      print({ bvid, ...result });
      return packOk.has(result.status) ? 0 : 1;
    }
    if (command === 'scan') {
      const results = await scanAndPack(packDeps);
      print(results);
      return results.every((result) => packOk.has(result.status)) ? 0 : 1;
    }
    const result = await runOnce({ ...packDeps, loadUpload, notify, onBatchTimeout });
    printUpload(result);
    return result.packed.every((item) => packOk.has(item.status))
      && result.uploads.every((item) => uploadOk.has(item.status)) ? 0 : 1;
  } finally {
    if (batchTimedOut) {
      // runBatch 无取消接口。退出前持有锁，防止仍在运行的插件与下一轮重叠。
      try { await drv?.close(); } finally { process.exit(1); }
    }
    try {
      await drv?.close();
    } finally {
      try { db?.close(); } finally { lock.release(); }
    }
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
