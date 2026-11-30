import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFakeCdp } from './helpers/fake-cdp.mjs';
import { bv, makeUploadFixture } from './helpers/ytsync-fakes.mjs';
import { searchStudio } from '../src/ytsync/studio-list.mjs';
import { uploadOne } from '../src/ytsync/upload.mjs';

const html = new URL('./fixtures/ytsync/studio-list.html', import.meta.url);
const url = 'https://studio.youtube.com/channel/UCtest';
const id = bv();
const title = '測試影片 01';
const sameTitle = { id: 'fake-video1', title };
const other = { id: 'fake-video2', title: '其他影片' };

async function studioDriver(pages) {
  const cdp = makeFakeCdp('ok', { html, url });
  await cdp.evaluate(1, `window.setupList(${JSON.stringify(pages)})`);
  return {
    ...cdp, withTab: async (_url, run) => run(1),
    nextClicks: () => cdp.evaluate(1, 'window.nextPageClicks()'),
  };
}

for (const [name, pages, nextClicks] of [
  ['Studio 筛选超时返回 unknown，runBatch 零次', [null], 0],
  ['Studio 分页未完成返回 unknown，runBatch 零次', [{ rows: [other], range: '1–1 / 2', next: true }, null], 1],
]) {
  test(name, async (t) => {
    const f = await makeUploadFixture(t);
    await f.pack(id);
    const studio = await studioDriver(pages);
    let query;
    const search = async (drv, title) => (query = await searchStudio(drv, title));
    const deps = { ...f.deps, drv: { ...f.deps.drv, ...studio }, searchStudio: search };
    assert.equal((await uploadOne(id, deps)).status, 'packed');
    assert.deepEqual(query, { status: 'unknown' });
    assert.match(f.calls.notifications[0], /Studio 查重结果不可用/);
    assert.equal(await studio.nextClicks(), nextClicks);
    assert.deepEqual(f.batches(), []);
  });
}

test('Studio 第二页发现精确同标题，runBatch 零次', async (t) => {
  const f = await makeUploadFixture(t);
  await f.pack(id);
  const studio = await studioDriver([
    { rows: [other], range: '1–1 / 2', next: true },
    { rows: [sameTitle], range: '2–2 / 2', prev: true },
  ]);
  const result = await uploadOne(id, { ...f.deps, drv: { ...f.deps.drv, ...studio }, searchStudio });
  assert.deepEqual(result, { status: 'uploaded', reason: '台账没匹配上', url: 'https://youtu.be/fake-video1' });
  assert.equal(await studio.nextClicks(), 1);
  assert.deepEqual(f.batches(), []);
});

test('Studio 标题前缀相同或仅简介匹配均不命中，空结果需有标志', async () => {
  const studio = await studioDriver([{
    rows: [{ ...sameTitle, title: `${title} 续篇` }, { ...other, desc: `${title} 公开 https://youtu.be/fake-video1` }],
    range: '1–2 / 2',
  }]);
  assert.deepEqual(await searchStudio(studio, title), { status: 'complete', rows: [] });
  assert.deepEqual(await searchStudio(await studioDriver([{ empty: true }]), title), { status: 'complete', rows: [] });
});

test('Studio 只从视频链接字段取 ID，忽略简介里的其他视频链接', async () => {
  const descLink = 'https://youtu.be/fake-video2';
  const studio = await studioDriver([{ rows: [{ ...sameTitle, descLink }], range: '1–1 / 1' }]);
  const result = await searchStudio(studio, title);
  assert.deepEqual(result, { status: 'complete', rows: [{ title, videoId: sameTitle.id, visibility: 'UNLISTED', published: true }] });
  const missing = await studioDriver([{ rows: [{ title, descLink }], range: '1–1 / 1' }]);
  assert.deepEqual(await searchStudio(missing, title), { status: 'unknown' });
});

test('Studio 选择器异常时搜索返回 unknown', async () => {
  const studio = await studioDriver([{ empty: true }]);
  const evaluate = studio.evaluate;
  studio.evaluate = async (tab, source) => {
    if (source.includes('const expected')) throw new Error('selector changed');
    return evaluate(tab, source);
  };
  assert.deepEqual(await searchStudio(studio, title), { status: 'unknown' });
});
