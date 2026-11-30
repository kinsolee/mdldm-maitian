import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { ensureWorksTables } from '../src/ops/works-db.mjs';
import { acquireYtSyncLock } from '../src/ytsync/lock.mjs';
import { makeLiveCdp } from '../src/ytsync/cdp-live.mjs';
import { ensureYtSyncTables, getRow, insertRow } from '../src/ytsync/store.mjs';

const cli = fileURLToPath(new URL('../src/ytsync/cli.mjs', import.meta.url));
const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/ytsync/bili-view.json', import.meta.url), 'utf8'));
const bvid = 'BV0000000001';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytsync-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t, { upload = false, since = '2026-12-01', view, missingSince = false } = {}) {
  const dir = scratch(t);
  const rootPath = path.join(dir, 'packs');
  const dbPath = path.join(dir, 'ops.db');
  const config = path.join(dir, 'config.json');
  const hooks = path.join(dir, 'hooks.mjs');
  const preload = path.join(dir, 'preload.mjs');
  const marker = path.join(dir, 'driver-imported');
  const lock = path.join(dir, 'data', 'ytsync.lock');
  fs.writeFileSync(config, JSON.stringify({ rootPath, youtubeSync: { upload, ...(!missingSince && { since }), ledgerDirs: [] } }));
  const paths = `export const ROOT = ${JSON.stringify(dir)}; export const opsDbPath = () => ${JSON.stringify(dbPath)};`;
  const opsUrl = 'data:text/javascript,' + encodeURIComponent(paths);
  fs.writeFileSync(hooks, `
    import { writeFileSync } from 'node:fs';
    export async function resolve(specifier, context, next) {
      if (specifier === '../ops/paths.mjs') return { url: ${JSON.stringify(opsUrl)}, shortCircuit: true };
      if (specifier.endsWith('/driver.mjs')) {
        writeFileSync(${JSON.stringify(marker)}, 'imported');
        throw new Error('测试禁止加载真实驱动');
      }
      return next(specifier, context);
    }
  `);
  fs.writeFileSync(preload, `
    import { register } from 'node:module';
    register('./hooks.mjs', import.meta.url);
    globalThis.fetch = async () => {
      const data = ${JSON.stringify(view ?? null)};
      if (!data) throw new Error('测试禁止真实网络请求');
      return { ok: true, json: async () => data };
    };
  `);
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  ensureWorksTables(db);
  ensureYtSyncTables(db);
  const run = (...args) => spawnSync(process.execPath, ['--import', preload, cli, ...args], {
    env: { ...process.env, MAITIAN_CONFIG: config }, encoding: 'utf8', timeout: 10_000,
  });
  return { db, run, lock, marker, rootPath };
}

for (const [name, fields] of [
  ['别的账号 BV', { owner: { mid: 99 } }],
  ['早于 since 的作品', { pubdate: Date.parse('2026-11-30T23:59:59+08:00') / 1000 }],
  ['未发布作品', { state: -1 }],
]) {
  test(`CLI 普通 pack 拒绝${name}，不进正式队列`, (t) => {
    const f = setup(t, { view: { ...fixture, data: { ...fixture.data, ...fields } } });
    const child = f.run('pack', bvid);
    assert.equal(child.status, 1, child.stderr);
    assert.equal(JSON.parse(child.stdout).status, 'refused');
    assert.equal(getRow(f.db, bvid), undefined);
    assert.equal(fs.existsSync(f.rootPath), false);
  });
}

test('CLI 缺少 since 拒绝 pack、隔离样例、scan 和 run，并提示配置', (t) => {
  const f = setup(t, { missingSince: true });
  for (const args of [['pack', bvid], ['pack', bvid, '--out', f.rootPath], ['scan'], ['run']]) {
    const child = f.run(...args);
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /请先配置 youtubeSync\.since/);
  }
  assert.equal(fs.existsSync(f.rootPath), false);
  assert.equal(fs.existsSync(f.lock + '.sqlite'), false);
  assert.equal(fs.existsSync(f.marker), false);
});

test('CLI run 在 upload=false 且有 packed 时不 import driver.mjs', (t) => {
  const f = setup(t);
  insertRow(f.db, { bvid, uid: '478358005', status: 'packed' });
  const child = f.run('run');
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { packed: [], uploads: [] });
  assert.equal(getRow(f.db, bvid).status, 'packed');
  assert.equal(fs.existsSync(f.marker), false);
});

test('CLI 已有存活超过一小时的锁持有进程，有另一条 packed 也不加载驱动', (t) => {
  const f = setup(t, { upload: true });
  insertRow(f.db, { bvid, uid: '478358005', status: 'packed' });
  fs.mkdirSync(path.dirname(f.lock));
  const old = { pid: process.pid, startedAt: new Date(Date.now() - 3_600_001).toISOString(), token: 'alive' };
  fs.writeFileSync(f.lock, JSON.stringify(old));
  const child = f.run('run');
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /已有 ytsync 正在运行/);
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal(getRow(f.db, bvid).status, 'packed');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.lock)), old);
});

test('新版上传锁由进程持有，进程终止后才能接管', { timeout: 10_000 }, async (t) => {
  const file = path.join(scratch(t), 'test.lock');
  const module = new URL('../src/ytsync/lock.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { acquireYtSyncLock } from ${JSON.stringify(module)};
    assert.ok(acquireYtSyncLock(${JSON.stringify(file)}));
    console.log('locked');
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const exit = once(child, 'exit');
  const ready = once(child.stdout, 'data');
  assert.match(String((await Promise.race([ready, exit]))[0]), /locked/);
  assert.equal(acquireYtSyncLock(file), null);
  child.kill('SIGKILL');
  await exit;
  const lock = acquireYtSyncLock(file);
  assert.ok(lock);
  lock.release();
});

test('store 模式字幕 setFiles 使用部署版 pluginDir，无模块时回落 config.pluginDir', async (t) => {
  const dir = scratch(t);
  const store = path.join(dir, 'store-package');
  const local = path.join(dir, 'local-package');
  for (const [folder, name] of [[store, 'store'], [local, 'local']]) {
    fs.mkdirSync(path.join(folder, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(folder, 'lib/cdp.js'), `
      export function setFiles(tab, expression, files) { throw new Error(JSON.stringify([${JSON.stringify(name)}, tab, expression, files])); }
    `);
  }
  const plugin = path.join(dir, 'plugin.mjs');
  fs.writeFileSync(plugin, `export const pluginDir = () => ${JSON.stringify(store)};`);
  const drv = { mode: 'direct' };
  const storeCdp = await makeLiveCdp(drv, { plugin: 'store' }, pathToFileURL(plugin));
  const localCdp = await makeLiveCdp(drv, { pluginDir: local }, pathToFileURL(path.join(dir, 'absent.mjs')));
  for (const [cdp, name] of [[storeCdp, 'store'], [localCdp, 'local']]) {
    await assert.rejects(cdp.setFiles(7, '#caption', ['/tmp/caption.srt']), {
      message: JSON.stringify([name, 7, '#caption', ['/tmp/caption.srt']]),
    });
  }
});
