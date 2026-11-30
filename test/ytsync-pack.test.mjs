import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureWorksTables, saveCollected } from '../src/ops/works-db.mjs';
import { makeBiliSource } from '../src/ytsync/bili-source.mjs';
import { loadYtSyncConfig } from '../src/ytsync/config.mjs';
import { findCandidates, packOne, scanAndPack } from '../src/ytsync/pack.mjs';
import { ensureYtSyncTables, getRow, insertRow } from '../src/ytsync/store.mjs';

const bv = (n) => 'BV' + String(n).padStart(10, '0');
const caption = '1\n00:00:01,000 --> 00:00:03,000\n软件剪视频\n';
const view = {
  uid: '478358005', published: true,
  title: '怎样用软件剪视频｜软件、教程', desc: '软件<教程>', durationSec: 180, cid: 123,
  tags: ['软件', '影片剪辑'],
  pubdate: Date.parse('2026-12-02T01:30:00+08:00') / 1000, pic: 'https://i0.hdslb.com/example.jpg',
  dimension: { width: 1080, height: 1920, rotate: 0 },
};
const note = {
  path: '/ledger/sample.md',
  fm: { title: '口播视频：怎样用软件剪视频', published: '2026-12-02', platforms: ['B站'] },
  links: { mp4: 'https://s3.kinso.in/vault/example.mp4', srt: 'https://s3.kinso.in/vault/example.srt' },
};

async function setup(t) {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-pack-'));
  const db = new DatabaseSync(':memory:');
  t.after(async () => {
    db.close();
    await fs.rm(rootPath, { recursive: true, force: true });
  });
  ensureWorksTables(db);
  ensureYtSyncTables(db);
  const cfg = loadYtSyncConfig({ youtubeSync: { since: '2026-12-01' } });
  const calls = [];
  const source = {
    view: async (bvid) => { calls.push(['view', bvid]); return view; },
    tags: async () => ['软件', 'AI', '软件'],
    downloadVideo: async (bvid, file) => { calls.push(['yt-dlp', bvid]); await fs.writeFile(file, 'bili video'); },
    downloadUrl: async (url, file) => { calls.push(['download', url]); await fs.writeFile(file, url.endsWith('.srt') ? caption : 'material'); return file; },
    tryAiSubtitle: async (bvid, file) => { calls.push(['ai-srt', bvid]); await fs.writeFile(file, caption); return file; },
    makeThumb: async (input, file) => fs.copyFile(input, file),
    probe: async () => ({ durationSec: 180.5, width: 1080, height: 1920, faststart: true }),
  };
  const add = (posts, { uid = cfg.biliUid, platformCode = 'Bili' } = {}) => {
    saveCollected(db, { runId: 'run', platformCode, uid, at: '2026-12-02', account: {}, posts: posts.map((p) => ({
      postTime: '2026-12-02 01:30:00', publishStatus: 'published', ...p,
    })) });
  };
  return { db, cfg, rootPath, source, ledger: [], now: () => Date.parse('2026-12-02T12:00:00+08:00'), add, calls };
}

test('仅取 since 起、目标账号已发布的作品，排除终态和达到重试上限的 BV', async (t) => {
  const ctx = await setup(t);
  ctx.add([
    { postId: bv(1), postTime: '2026-11-30 23:59:59' },
    { postId: bv(2), postTime: '2026-12-01 00:00:00' },
    { postId: bv(3), publishStatus: 'auditing' },
    { postId: bv(4), publishStatus: 'scheduled' },
    ...Array.from({ length: 7 }, (_, i) => ({ postId: bv(i + 5) })),
  ]);
  ctx.add([{ postId: bv(12) }], { uid: '99' });
  ctx.add([{ postId: bv(13) }], { platformCode: 'YouTube' });
  for (const [n, status, attempts] of [
    [5, 'packed', 0], [6, 'no-subtitle', 0], [7, 'pack-failed', 2], [8, 'pack-failed', 3],
    [9, 'uploading', 0], [10, 'filled', 0], [11, 'failed-unknown', 0],
  ]) insertRow(ctx.db, { bvid: bv(n), uid: ctx.cfg.biliUid, status, attempts });
  assert.deepEqual(findCandidates(ctx.db, ctx.cfg).map((r) => r.bvid), [bv(2), bv(6), bv(7)]);
});

test('179 秒和台账已发布时均在下载前停止', async (t) => {
  const ctx = await setup(t);
  const sourceView = ctx.source.view;
  ctx.source.view = async (bvid) => ({ ...await sourceView(bvid), durationSec: bvid === bv(1) ? 179 : 180 });
  ctx.ledger = [{ ...note, fm: { ...note.fm, youtube: '已发布' } }];
  assert.equal((await packOne(bv(1), ctx)).status, 'short');
  assert.equal((await packOne(bv(2), ctx)).status, 'ledger-published');
  assert.deepEqual(ctx.calls, [['view', bv(1)], ['view', bv(2)]]);
  assert.deepEqual(await fs.readdir(ctx.rootPath), []);
});

test('180 秒竖屏可打包，优先公共原片和字幕，第二次 scan 跳过', async (t) => {
  const ctx = await setup(t);
  ctx.add([{ postId: bv(1) }]);
  ctx.ledger = [note];
  const [{ status, packDir }] = await scanAndPack(ctx);
  assert.equal(status, 'packed');
  assert.equal(getRow(ctx.db, bv(1)).postTime, '2026-12-02 01:30:00');
  assert.equal(path.basename(packDir), `2026-12-02-${bv(1)}-youtube`);
  assert.deepEqual(ctx.calls, [['view', bv(1)], ['download', note.links.srt], ['download', note.links.mp4], ['download', view.pic]]);
  assert.equal(await fs.readFile(path.join(packDir, '字幕.zh-TW.srt'), 'utf8'), caption.replace('软件剪视频', '軟體剪影片'));
  const bundle = JSON.parse(await fs.readFile(path.join(packDir, 'publish.json'), 'utf8'));
  assert.ok(!Object.hasOwn(bundle, 'schedule'));
  assert.deepEqual(bundle.ytsync, { bvid: bv(1), srt: '字幕.zh-TW.srt', visibility: 'UNLISTED', madeForKids: false });
  assert.deepEqual(bundle.platforms.youtube.tags, ['軟體', '影片剪輯', 'AI', '怎樣用軟體剪影片', '教程']);
  const files = new Set(['成片.mp4', '字幕.zh-TW.srt', '封面/cover-16x9.jpg', 'publish.json']);
  const plugin = path.join(os.homedir(), 'code/github/CzzzzzzJ/mdldm-maitian-publisher/lib/bundle.js');
  if (await fs.stat(plugin).catch((err) => { if (err.code === 'ENOENT') return null; throw err; })) {
    const { validate } = await import(pathToFileURL(plugin).href);
    assert.deepEqual(validate(bundle, files).errors, []);
  }
  const manifest = JSON.parse(await fs.readFile(path.join(packDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.video.source, 'ledger-s3');
  assert.equal(manifest.video.portrait, true);
  assert.equal(manifest.video.faststart, true);
  assert.equal(manifest.subtitle.source, 'ledger-s3');
  assert.deepEqual(new Set(Object.keys(manifest.files)), files);
  for (const [name, info] of Object.entries(manifest.files)) {
    const bytes = await fs.readFile(path.join(packDir, name));
    assert.deepEqual(info, { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  assert.deepEqual(await scanAndPack(ctx), []);
  assert.equal(ctx.calls.length, 4);
});

test('缺字幕没有可发布目录，补齐台账后下轮可打包', async (t) => {
  const ctx = await setup(t);
  ctx.add([{ postId: bv(1) }]);
  ctx.source.tryAiSubtitle = async () => null;
  assert.equal((await scanAndPack(ctx))[0].status, 'no-subtitle');
  assert.deepEqual(await fs.readdir(ctx.rootPath), []);
  assert.deepEqual(ctx.calls, [['view', bv(1)]]);
  ctx.ledger = [note];
  assert.equal((await scanAndPack(ctx))[0].status, 'packed');
});

test('无公共原片与台账字幕时走匿名 yt-dlp 路径', async (t) => {
  const ctx = await setup(t);
  const { status, packDir } = await packOne(bv(1), ctx);
  assert.equal(status, 'packed');
  const manifest = JSON.parse(await fs.readFile(path.join(packDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.video.source, 'yt-dlp');
  assert.equal(manifest.subtitle.source, 'bili-ai');
  assert.deepEqual(ctx.calls.slice(0, 3), [['view', bv(1)], ['ai-srt', bv(1)], ['yt-dlp', bv(1)]]);
});

test('隔离样例 pack --out 的打包入口允许其他账号或旧作品，正式队列空白', async (t) => {
  const ctx = await setup(t);
  ctx.source.view = async () => ({ ...view, uid: '99', pubdate: Date.parse('2026-11-30T12:00:00+08:00') / 1000 });
  const result = await packOne(bv(1), { ...ctx, db: undefined });
  assert.equal(result.status, 'packed');
  assert.equal(getRow(ctx.db, bv(1)), undefined);
  assert.ok((await fs.stat(path.join(result.packDir, 'publish.json'))).isFile());
});

test('作品详情无法验证资格时不写正式队列', async (t) => {
  const ctx = await setup(t);
  ctx.source.view = async () => { throw new Error('公开接口超时'); };
  assert.deepEqual(await packOne(bv(1), ctx), { status: 'pack-failed', reason: '公开接口超时' });
  assert.equal(getRow(ctx.db, bv(1)), undefined);
});

test('下载失败、非 faststart 或时长差超过 2 秒均不产出包，3 次后不再尝试', async (t) => {
  const ctx = await setup(t);
  ctx.add([{ postId: bv(1) }]);
  const download = ctx.source.downloadVideo;
  ctx.source.downloadVideo = async () => { throw new Error('网络失败'); };
  const [first] = await scanAndPack(ctx);
  assert.deepEqual(first, { bvid: bv(1), status: 'pack-failed', reason: '网络失败' });
  ctx.source.downloadVideo = download;
  ctx.source.probe = async () => ({ durationSec: 180, width: 1920, height: 1080, faststart: false });
  assert.match((await scanAndPack(ctx))[0].reason, /faststart/);
  ctx.source.probe = async () => ({ durationSec: 182.01, width: 1920, height: 1080, faststart: true });
  assert.match((await scanAndPack(ctx))[0].reason, /超过 2 秒/);
  assert.equal(getRow(ctx.db, bv(1)).attempts, 3);
  assert.deepEqual(await scanAndPack(ctx), []);
  assert.equal((await packOne(bv(1), ctx)).status, 'pack-failed');
  assert.equal(ctx.calls.filter(([op]) => op === 'view').length, 3);
  assert.deepEqual(await fs.readdir(ctx.rootPath), []);
});

test('公开 B 站接口不带凭据，yt-dlp 忽略本机配置和账号 cookies', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-source-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));
  const fixture = JSON.parse(await fs.readFile(new URL('./fixtures/ytsync/bili-view.json', import.meta.url), 'utf8'));
  const calls = [];
  const source = makeBiliSource({
    tmpDir,
    fetchImpl: async (url, init) => {
      calls.push([new URL(url).pathname, init.credentials, init.headers.Cookie]);
      return { ok: true, json: async () => url.includes('/tags')
        ? { code: 0, data: [{ tag_name: '软件' }] } : fixture };
    },
    execFileImpl: async (program, args) => { calls.push([program, ...args]); },
  });
  const detail = await source.view(bv(1));
  assert.equal(detail.pic, 'https://i0.hdslb.com/example.jpg');
  assert.equal(detail.uid, '478358005');
  assert.equal(detail.published, true);
  assert.deepEqual(detail.tags, ['软件剪辑']);
  assert.deepEqual(await source.tags(bv(1)), ['软件']);
  assert.equal(await source.tryAiSubtitle(bv(1), path.join(tmpDir, 'sub.srt')), null);
  assert.deepEqual(calls.slice(0, 2), [
    ['/x/web-interface/view', 'omit', undefined], ['/x/tag/archive/tags', 'omit', undefined],
  ]);
  assert.deepEqual(calls[2].slice(0, 5), ['yt-dlp', '--ignore-config', '--no-cookies', '--no-cookies-from-browser', '--no-playlist']);
  assert.ok(calls[2].includes('--skip-download'));
  await assert.rejects(source.downloadUrl('http://example.com/file', path.join(tmpDir, 'f')), /HTTPS/);
});
