import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { makeFakeCdp } from './helpers/fake-cdp.mjs';
import { setVideoLanguage, uploadCaptions, setNotMadeForKids, setVisibility, readBack, submit } from '../src/ytsync/studio-steps.mjs';

const tab = 1;
const srt = '字幕.zh-TW.srt';
const want = {
  videoId: 'fake-video1', title: '測試影片', desc: '第一行\n第二行', madeForKids: false,
  visibility: 'UNLISTED', captionLanguage: '中文（台湾）',
};
const probe = (cdp) => cdp.evaluate(tab, 'window.__probe()');

async function fill(cdp, visibility = want.visibility) {
  assert.deepEqual(await setVideoLanguage(cdp, tab, '中文'), { ok: true });
  assert.deepEqual(await uploadCaptions(cdp, tab, srt, want.captionLanguage), { ok: true });
  assert.deepEqual(await setNotMadeForKids(cdp, tab), { ok: true });
  assert.deepEqual(await setVisibility(cdp, tab, visibility), { ok: true });
}

test('UNLISTED：语言、字幕、非儿童和公开范围都能回读', async () => {
  const cdp = makeFakeCdp();
  await fill(cdp);
  assert.deepEqual(await readBack(cdp, tab, want), { ok: true, diffs: [] });
  assert.deepEqual(await probe(cdp), {
    doneClicks: 0, files: [resolve(srt)], visibility: 'UNLISTED',
    videoLanguage: '中文', kids: 'VIDEO_MADE_FOR_KIDS_NOT_MFK', captions: ['中文（台湾）'],
  });
});

test('PUBLIC：公开范围选中 PUBLIC', async () => {
  const cdp = makeFakeCdp();
  await fill(cdp, 'PUBLIC');
  assert.equal((await probe(cdp)).visibility, 'PUBLIC');
  assert.deepEqual(await readBack(cdp, tab, { ...want, visibility: 'PUBLIC' }), { ok: true, diffs: [] });
});

test('没有 REVIEW 时可以用下一步进入 PRIVATE，按「保存」提交', async () => {
  const cdp = makeFakeCdp();
  await cdp.evaluate(tab, 'document.querySelector("button[test-id=REVIEW]").remove()');
  await fill(cdp, 'PRIVATE');
  assert.equal((await probe(cdp)).visibility, 'PRIVATE');
  assert.deepEqual(await submit(cdp, tab, { ...want, visibility: 'PRIVATE' }), { clicked: true });
  assert.equal((await probe(cdp)).doneClicks, 1);
});

for (const mode of ['no-subtitle-button', 'layout-changed']) {
  test(`${mode}：步骤失败，没选字幕文件也没提交`, async () => {
    const cdp = makeFakeCdp(mode);
    if (mode === 'no-subtitle-button') {
      assert.deepEqual(await setVideoLanguage(cdp, tab, '中文'), { ok: true });
    } else {
      assert.deepEqual(await setVideoLanguage(cdp, tab, '中文'), { ok: false, reason: '找不到 YouTube 上传对话框' });
    }
    assert.deepEqual(await uploadCaptions(cdp, tab, srt, want.captionLanguage), { ok: false, reason: '找不到添加字幕入口' });
    assert.equal((await submit(cdp, tab, want)).clicked, false);
    const state = await probe(cdp);
    assert.deepEqual(state.files, []);
    assert.equal(state.doneClicks, 0);
  });
}

test('kids-stuck：点了非儿童选项但回读不一致', async () => {
  const cdp = makeFakeCdp('kids-stuck');
  assert.deepEqual(await setNotMadeForKids(cdp, tab), { ok: false, reason: '非儿童选项回读不一致' });
  assert.ok((await readBack(cdp, tab, want)).diffs.includes('非儿童选项回读不一致'));
  assert.equal((await probe(cdp)).doneClicks, 0);
});

test('privacy-missing：找不到 UNLISTED，保留 PRIVATE 且没提交', async () => {
  const cdp = makeFakeCdp('privacy-missing');
  assert.deepEqual(await setNotMadeForKids(cdp, tab), { ok: true });
  assert.deepEqual(await setVisibility(cdp, tab, 'UNLISTED'), { ok: false, reason: '找不到公开范围「UNLISTED」' });
  assert.equal((await submit(cdp, tab, want)).clicked, false);
  const state = await probe(cdp);
  assert.equal(state.visibility, 'PRIVATE');
  assert.equal(state.doneClicks, 0);
});

test('done-disabled：提交按钮不可点', async () => {
  const cdp = makeFakeCdp('done-disabled');
  await fill(cdp);
  assert.deepEqual(await submit(cdp, tab, want), { clicked: false, reason: '提交按钮不可点' });
  assert.equal((await probe(cdp)).doneClicks, 0);
});

test('PUBLIC 的提交按钮文字为「保存」时不点', async () => {
  const cdp = makeFakeCdp();
  await fill(cdp, 'PUBLIC');
  await cdp.evaluate(tab, "document.getElementById('done-button').textContent = '保存'");
  assert.deepEqual(await submit(cdp, tab, { ...want, visibility: 'PUBLIC' }), { clicked: false, reason: '提交按钮文字不符：保存' });
  assert.equal((await probe(cdp)).doneClicks, 0);
});

test('定时展开时回读失败且不能提交', async () => {
  const cdp = makeFakeCdp();
  await fill(cdp);
  await cdp.evaluate(tab, "document.getElementById('second-container-expand-button').click()");
  assert.deepEqual(await setVisibility(cdp, tab, want.visibility), { ok: false, reason: '定时已展开' });
  assert.deepEqual(await readBack(cdp, tab, want), { ok: false, diffs: ['定时已展开'] });
  assert.equal((await submit(cdp, tab, want)).clicked, false);
  assert.equal((await probe(cdp)).doneClicks, 0);
});

test('回读指出标题、简介全文、公开范围和字幕语言的差异', async () => {
  const cdp = makeFakeCdp();
  await fill(cdp);
  const expected = { ...want, title: '其他标题', desc: '一行', visibility: 'PUBLIC', captionLanguage: '中文' };
  assert.deepEqual(await readBack(cdp, tab, expected), {
    ok: false, diffs: ['标题不一致', '简介全文不一致', '公开范围不一致', '字幕语言不一致'],
  });
});

test('正常提交只点一次，对话框继续显示时也不重复点', async () => {
  const cdp = makeFakeCdp();
  await fill(cdp);
  assert.deepEqual(await readBack(cdp, tab, want), { ok: true, diffs: [] });
  assert.deepEqual(await submit(cdp, tab, want), { clicked: true });
  assert.deepEqual(await submit(cdp, tab, want), { clicked: false, reason: '这个上传对话框已经点过提交' });
  assert.equal((await probe(cdp)).doneClicks, 1);
});

test('简介允许 CRLF、CR 与首尾空白差异', async () => {
  const cdp = makeFakeCdp();
  await fill(cdp);
  const expected = { ...want, desc: ' \r\n第一行\r第二行\r\n ' };
  assert.deepEqual(await readBack(cdp, tab, expected), { ok: true, diffs: [] });
  assert.deepEqual(await submit(cdp, tab, expected), { clicked: true });
});
