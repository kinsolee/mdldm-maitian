import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getRow, insertRow } from '../src/ytsync/store.mjs';
import { runOnce, submitFilled, uploadOne } from '../src/ytsync/upload.mjs';
import { bv, makeUploadFixture, published } from './helpers/ytsync-fakes.mjs';

const id = bv();
const cli = fileURLToPath(new URL('../src/ytsync/cli.mjs', import.meta.url));

test('upload=false 时 run 只打包，upload 和 submit 的模块与 CLI 入口直接拒绝', async (t) => {
  const f = await makeUploadFixture(t, { config: { upload: false } });
  f.works(id);
  const result = await runOnce({
    ...f.deps,
    loadUpload: () => assert.fail('upload=false 不应加载 driver'),
  });
  assert.equal(result.packed[0].status, 'packed');
  assert.deepEqual(result.uploads, []);
  assert.deepEqual(f.calls.downloads, [id]);
  await assert.rejects(uploadOne(id, f.deps), /youtubeSync\.upload=false/);
  await assert.rejects(submitFilled(id, f.deps), /youtubeSync\.upload=false/);
  assert.deepEqual(f.calls.driver, []);
  for (const command of ['upload', 'submit']) {
    const child = spawnSync(process.execPath, [cli, command, id], {
      encoding: 'utf8', env: { ...process.env, MAITIAN_CONFIG: path.join(f.dir, 'missing-config.json') },
    });
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stderr, /youtubeSync\.upload=false/);
  }
});

test('Studio 同标题草稿记 exists，单一已发布且带链接则回读，均不调用插件上传', async (t) => {
  for (const [line, status] of [['草稿 https://youtu.be/fake-video1', 'exists'], [published, 'uploaded']]) {
    const f = await makeUploadFixture(t, { rows: [[line]] });
    await f.pack(id);
    const result = await uploadOne(id, f.deps);
    assert.equal(result.status, status);
    assert.equal(result.url, status === 'uploaded' ? 'https://youtu.be/fake-video1' : undefined);
    assert.deepEqual(f.batches(), []);
    assert.equal((await f.probe()).doneClicks, 0);
  }
});

test('上传前重新读台账，打包后标为已发布的条目跳过', async (t) => {
  const f = await makeUploadFixture(t);
  await f.note(id, '未发布');
  assert.equal((await f.pack(id)).status, 'packed');
  const filename = await f.note(id, '已发布');
  const result = await uploadOne(id, f.deps);
  assert.deepEqual(result, { status: 'ledger-published', reason: '台账已发布' });
  assert.equal(getRow(f.db, id).ledgerPath, filename);
  assert.deepEqual(f.calls.driver, []);
  assert.deepEqual(f.calls.titles, []);
});

test('uploading、filled、failed-unknown 不会被 run 自动重试', async (t) => {
  const f = await makeUploadFixture(t);
  const ids = [bv(1), bv(2), bv(3)];
  f.works(...ids);
  for (const [i, status] of ['uploading', 'filled', 'failed-unknown'].entries()) {
    insertRow(f.db, { bvid: ids[i], uid: f.deps.cfg.biliUid, status });
  }
  const result = await runOnce({ ...f.deps, loadUpload: () => assert.fail('没有可上传项') });
  assert.deepEqual(result, { packed: [], uploads: [] });
  assert.deepEqual(f.calls.driver, []);
  assert.deepEqual(f.calls.downloads, []);
});

test('runBatch 抛错记 failed-unknown，下轮既不打包也不上传', async (t) => {
  const f = await makeUploadFixture(t, { batchError: new Error('上传后断线') });
  f.works(id);
  const first = await runOnce(f.deps);
  assert.equal(first.uploads[0].status, 'failed-unknown');
  assert.match(first.uploads[0].reason, /上传后断线/);
  assert.match(f.calls.notifications[0], /人工核对 Studio/);
  assert.deepEqual(await runOnce(f.deps), { packed: [], uploads: [] });
  assert.deepEqual(f.batches(), [id]);
  assert.equal((await f.probe()).doneClicks, 0);
});

test('Studio 步骤失败记 filled，截到失败步骤，通知原因且从未点提交', async (t) => {
  const f = await makeUploadFixture(t, { mode: 'no-subtitle-button' });
  const { packDir } = await f.pack(id);
  const result = await uploadOne(id, f.deps);
  assert.equal(result.status, 'filled');
  assert.match(result.reason, /找不到添加字幕入口/);
  assert.match(f.calls.notifications[0], /找不到添加字幕入口/);
  assert.deepEqual((await fs.readdir(path.join(packDir, '发布档案'))).sort(), ['step-1.jpg', 'step-2.jpg']);
  assert.equal((await f.probe()).doneClicks, 0);
});

test('--stop-before-submit 留在 filled，手工认领唯一对话框后只提交一次', async (t) => {
  const f = await makeUploadFixture(t, { rows: [[], [published]] });
  await f.pack(id);
  assert.equal((await uploadOne(id, { ...f.deps, stopBeforeSubmit: true })).status, 'filled');
  assert.equal((await f.probe()).doneClicks, 0);
  assert.equal((await submitFilled(id, f.deps)).status, 'uploaded');
  assert.equal((await submitFilled(id, f.deps)).status, 'uploaded');
  assert.equal((await f.probe()).doneClicks, 1);
  assert.equal(f.calls.driver.filter((c) => c === 'adoptTabs').length, 1);
  assert.deepEqual(f.batches(), [id]);
});

test('人工提交拦截多个对话框和不一致的回读', async (t) => {
  const f = await makeUploadFixture(t);
  await f.pack(id);
  await uploadOne(id, { ...f.deps, stopBeforeSubmit: true });
  const multiple = { ...f.deps.drv, adoptTabs: async () => [7, 8] };
  assert.match((await submitFilled(id, { ...f.deps, drv: multiple })).reason, /有 2 个/);
  await f.deps.cdp.evaluate(7, 'document.querySelector("#textbox").textContent = "其他视频"');
  assert.match((await submitFilled(id, f.deps)).reason, /标题不一致/);
  assert.equal(getRow(f.db, id).status, 'filled');
  assert.equal((await f.probe()).doneClicks, 0);
});

test('提交一次后核对唯一不公开行及 URL，台账写回并记录旧值', async (t) => {
  const f = await makeUploadFixture(t, { rows: [[], ['草稿 https://youtu.be/fake-video1'], [published]] });
  const note = await f.note(id, '未发布');
  const { packDir } = await f.pack(id);
  const result = await uploadOne(id, f.deps);
  assert.deepEqual(result, { status: 'uploaded', url: 'https://youtu.be/fake-video1' });
  assert.equal(getRow(f.db, id).visibility, 'UNLISTED');
  assert.equal((await f.probe()).doneClicks, 1);
  assert.equal(f.calls.sleeps.filter((ms) => ms === 30_000).length, 1);
  assert.deepEqual((await fs.readdir(path.join(packDir, '发布档案'))).sort(),
    ['step-1.jpg', 'step-2.jpg', 'step-3.jpg', 'step-4.jpg', 'step-5.jpg']);
  const text = await fs.readFile(note, 'utf8');
  assert.match(text, /^youtube: 已发布$/m);
  assert.match(text, /^youtube_url: https:\/\/youtu\.be\/fake-video1$/m);
  assert.match(text, /^youtube_visibility: 不公开$/m);
  assert.ok(text.endsWith('\n正文原封保留。\n'));
  const log = f.db.prepare('SELECT detail FROM yt_sync_log WHERE bvid=? ORDER BY id DESC LIMIT 1').get(id);
  assert.equal(JSON.parse(log.detail).old.youtube, '未发布');
});

test('找不到台账或台账写回失败后，视频仍是已回读的 uploaded', async (t) => {
  for (const hasNote of [false, true]) {
    const f = await makeUploadFixture(t, { rows: [[], [published]] });
    if (hasNote) await f.note(id);
    await f.pack(id);
    const result = await uploadOne(id, { ...f.deps, writeLedger: async () => { throw new Error('台账只读'); } });
    assert.equal(result.status, 'uploaded');
    assert.equal(result.reason, hasNote ? '视频已回读，台账写回失败：台账只读' : '台账没匹配上');
    assert.equal((await f.probe()).doneClicks, 1);
  }
});

test('提交后始终读不到有效且唯一的行，记 failed-unknown 且不点第二次', async (t) => {
  const f = await makeUploadFixture(t, {
    rows: [[], [], ['公开 https://youtu.be/fake-video1'], [published, published], ['不公开 待处理 https://youtu.be/fake-video1'], null, []],
  });
  f.works(id);
  await f.pack(id);
  const result = await uploadOne(id, f.deps);
  assert.equal(result.status, 'failed-unknown');
  assert.match(f.calls.notifications[0], /提交结果未回读/);
  assert.equal(f.calls.titles.length, 7);
  assert.equal(f.calls.sleeps.filter((ms) => ms === 30_000).length, 5);
  assert.deepEqual(await runOnce(f.deps), { packed: [], uploads: [] });
  assert.equal((await submitFilled(id, f.deps)).status, 'failed-unknown');
  assert.equal((await f.probe()).doneClicks, 1);
  assert.deepEqual(f.batches(), [id]);
});

test('maxPerRun=1 只认领最早的一条 packed', async (t) => {
  const f = await makeUploadFixture(t, { rows: [[], [published]] });
  await f.pack(bv(3));
  await f.pack(bv(2));
  const result = await runOnce(f.deps);
  assert.equal(result.uploads.length, 1);
  assert.equal(result.uploads[0].bvid, bv(2));
  assert.equal(getRow(f.db, bv(3)).status, 'packed');
  assert.deepEqual(f.batches(), [bv(2)]);
});

test('查重不可读或未确认登录时保留 packed，尚未调用上传插件', async (t) => {
  const f = await makeUploadFixture(t, { rows: [null] });
  await f.pack(id);
  const drv = { ...f.deps.drv, checkLogin: async () => ({ youtube: { ok: false, reason: '会话过期' } }) };
  assert.match((await uploadOne(id, { ...f.deps, drv })).reason, /会话过期/);
  assert.match((await uploadOne(id, f.deps)).reason, /Studio 查重结果不可用/);
  assert.equal(getRow(f.db, id).status, 'packed');
  assert.deepEqual(f.batches(), []);
});
