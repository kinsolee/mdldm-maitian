import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getRow, insertRow } from '../src/ytsync/store.mjs';
import { runOnce, submitFilled, uploadOne } from '../src/ytsync/upload.mjs';
import { writeLedgerYoutube } from '../src/ytsync/ledger.mjs';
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
  for (const [line, status] of [[{ ...published, visibility: null, published: false }, 'exists'], [published, 'uploaded']]) {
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
  const f = await makeUploadFixture(t, { rows: [[], [{ ...published, published: false }], [published]] });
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
    rows: [[], [], [{ ...published, visibility: 'PUBLIC' }], [published, published], [{ ...published, published: false }], null, []],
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

test('Studio 唯一同标题私享只记 exists，台账保留原状', async (t) => {
  const f = await makeUploadFixture(t, { rows: [[{ ...published, visibility: 'PRIVATE' }]] });
  const note = await f.note(id, '未发布');
  await f.pack(id);
  const original = await fs.readFile(note, 'utf8');
  assert.equal((await uploadOne(id, f.deps)).status, 'exists');
  assert.equal(getRow(f.db, id).ytUrl, null);
  assert.equal(await fs.readFile(note, 'utf8'), original);
  assert.deepEqual(f.batches(), []);
});

test('提交后同标题不同 ID 无法回读为 uploaded', async (t) => {
  const f = await makeUploadFixture(t, { rows: [[], [{ ...published, videoId: 'fake-video2' }]] });
  await f.pack(id);
  assert.equal((await uploadOne(id, f.deps)).status, 'failed-unknown');
  const row = getRow(f.db, id);
  assert.equal(row.studioVideoId, 'fake-video1');
  assert.equal(row.ytUrl, null);
  assert.equal((await f.probe()).doneClicks, 1);
});

test('提交回读命中绑定 ID 时不会选中其他同标题行', async (t) => {
  const f = await makeUploadFixture(t, { rows: [[], [{ ...published, videoId: 'fake-video2' }, published]] });
  await f.pack(id);
  assert.equal((await uploadOne(id, f.deps)).url, 'https://youtu.be/fake-video1');
});

test('人工提交拒绝标题相同但 ID 不同的对话框', async (t) => {
  const f = await makeUploadFixture(t);
  await f.pack(id);
  await uploadOne(id, { ...f.deps, stopBeforeSubmit: true });
  await f.deps.cdp.evaluate(7, 'document.querySelector("#video-url").href = "https://youtu.be/fake-video2"');
  assert.match((await submitFilled(id, f.deps)).reason, /Studio 视频 ID 不一致/);
  assert.equal((await f.probe()).doneClicks, 0);
});

test('旧 filled 记录没有 Studio ID 时禁止人工续提并通知', async (t) => {
  const f = await makeUploadFixture(t);
  insertRow(f.db, { bvid: id, uid: f.deps.cfg.biliUid, status: 'filled' });
  const result = await submitFilled(id, { ...f.deps, loadUpload: () => assert.fail('不应加载驱动') });
  assert.equal(result.status, 'filled');
  assert.match(f.calls.notifications[0], /没有绑定 Studio 视频 ID/);
  assert.equal((await f.probe()).doneClicks, 0);
});

for (const [change, mutation, reason] of [
  ['标题变化', 'document.querySelector("#textbox").textContent = "另一个标题"', /标题不一致/],
  ['字幕消失', 'document.querySelector("[data-caption-language]").remove()', /字幕语言不一致/],
  ['同样行数的简介正文变化', 'document.querySelectorAll("#textbox")[1].textContent = document.querySelectorAll("#textbox")[1].textContent.replace("第一行", "别的文字")', /简介全文不一致/],
]) {
  test(`人工回读通过后${change}，最终点击零次`, async (t) => {
    const f = await makeUploadFixture(t);
    await f.pack(id);
    await uploadOne(id, { ...f.deps, stopBeforeSubmit: true });
    const evaluate = f.deps.cdp.evaluate;
    let verified;
    const cdp = { ...f.deps.cdp, async evaluate(tab, source) {
      const result = await evaluate(tab, source);
      if (source.includes('return { ok: diffs.length')) {
        verified = result.ok;
        await evaluate(tab, mutation);
      }
      return result;
    } };
    assert.match((await submitFilled(id, { ...f.deps, cdp })).reason, reason);
    assert.equal(verified, true);
    assert.equal(getRow(f.db, id).status, 'filled');
    assert.equal((await f.probe()).doneClicks, 0);
  });
}

for (const [name, indent] of [['顶格', ''], ['缩进', '  ']]) {
  test(`台账 platforms ${name}列表可识别，已发布在下载或加载驱动前停止`, async (t) => {
    const f = await makeUploadFixture(t, { config: { maxPerRun: 2 } });
    const item = (bvid, state) => f.note(bvid, state, `platforms:\n${indent}- 抖音\n${indent}- B站`);
    await item(id, '已发布');
    assert.equal((await f.pack(id)).status, 'ledger-published');
    assert.deepEqual(f.calls.downloads, []);
    const packed = bv(4);
    assert.equal((await f.pack(packed)).status, 'packed');
    await item(packed, '已发布');
    const result = await runOnce({ ...f.deps, loadUpload: () => assert.fail('台账已发布，不加载驱动') });
    assert.equal(result.uploads[0].status, 'ledger-published');
    assert.deepEqual(f.calls.driver, []);
    assert.deepEqual(f.calls.downloads, [packed]);
  });
}

test('台账最后读取时外部保存，保留正文并记录台账写回冲突', async (t) => {
  const f = await makeUploadFixture(t, { rows: [[], [published]] });
  const note = await f.note(id, '未发布');
  const externalText = (await fs.readFile(note, 'utf8')).replace('正文原封保留。', '编辑者的新正文。');
  await f.pack(id);
  const result = await uploadOne(id, { ...f.deps, writeLedger: (file, values) => writeLedgerYoutube(file, values, {
    readCurrent(filename, encoding) {
      const original = readFileSync(filename, encoding);
      writeFileSync(filename, externalText, encoding);
      return original;
    },
  }) });
  assert.equal(result.status, 'uploaded');
  assert.equal(result.reason, '台账写回冲突');
  assert.equal(getRow(f.db, id).reason, '台账写回冲突');
  assert.match(f.calls.notifications[0], /台账写回冲突/);
  assert.equal(await fs.readFile(note, 'utf8'), externalText);
  assert.deepEqual(await fs.readdir(path.dirname(note)), [path.basename(note)]);
});

test('runBatch 总时限超时标记 failed-unknown 并通知，不启动下一条', async (t) => {
  const f = await makeUploadFixture(t, { config: { maxPerRun: 2 } });
  await f.pack(id);
  await f.pack(bv(2));
  let batches = 0;
  let timedOut = 0;
  const drv = { ...f.deps.drv, runBatch: async () => { batches++; await new Promise(() => {}); } };
  const result = await runOnce({ ...f.deps, drv, batchTimeoutMs: 10, onBatchTimeout: () => { timedOut++; } });
  assert.deepEqual(result.uploads.map((row) => [row.bvid, row.status]), [[id, 'failed-unknown']]);
  assert.equal(timedOut, 1);
  assert.equal(batches, 1);
  assert.equal(getRow(f.db, bv(2)).status, 'packed');
  assert.match(f.calls.notifications[0], /总时限（4 小时）/);
  assert.equal((await f.probe()).doneClicks, 0);
});

for (const stage of ['loadPack', 'ensure', 'checkLogin']) {
  test(`runOnce 单条 ${stage} 抛错仍保留 packed、通知并继续下一条`, async (t) => {
    const f = await makeUploadFixture(t, { config: { maxPerRun: 2 }, rows: [[published]] });
    const first = await f.pack(id);
    await f.pack(bv(2));
    const drv = { ...f.deps.drv };
    if (stage === 'loadPack') await fs.rm(path.join(first.packDir, 'publish.json'));
    else {
      let calls = 0;
      drv[stage] = async (...args) => {
        if (++calls === 1) throw new Error(`故障：${stage}`);
        return f.deps.drv[stage](...args);
      };
    }
    const result = await runOnce({ ...f.deps, drv });
    assert.deepEqual(result.uploads.map(({ bvid, status }) => [bvid, status]), [[id, 'packed'], [bv(2), 'uploaded']]);
    assert.equal(getRow(f.db, id).status, 'packed');
    assert.match(f.calls.notifications[0], /处理上传条目失败/);
    assert.match(f.calls.notifications[0], stage === 'loadPack' ? /publish\.json/ : new RegExp(stage));
  });
}

test('点击后 CDP 断线记 failed-unknown，下轮不补点', async (t) => {
  const f = await makeUploadFixture(t);
  await f.pack(id);
  const evaluate = f.deps.cdp.evaluate;
  const cdp = { ...f.deps.cdp, async evaluate(tab, source) {
    const result = await evaluate(tab, source);
    if (source.includes('b.click()') && result?.clicked) throw new Error('点击后断线');
    return result;
  } };
  assert.equal((await uploadOne(id, { ...f.deps, cdp })).status, 'failed-unknown');
  assert.deepEqual((await runOnce(f.deps)).uploads, []);
  assert.equal((await f.probe()).doneClicks, 1);
});
