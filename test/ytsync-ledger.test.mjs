import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ledgerYoutubeState, matchLedger, scanLedger, writeLedgerYoutube } from '../src/ytsync/ledger.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/ytsync/ledger/', import.meta.url));
const video = { title: '怎样用软件剪视频｜视频剪辑、字幕', postTime: '2026-12-01 23:45:01' };

test('匹配发布日期在 1 天内且平台含 B 站的相似笔记，平分拒绝匹配', async () => {
  const [note] = await scanLedger([fixtures, path.join(fixtures, 'absent')]);
  assert.deepEqual(note.fm.platforms, ['抖音', 'B站']);
  assert.equal(decodeURI(note.links.mp4), 'https://s3.kinso.in/vault/原片.mp4');
  assert.equal(decodeURI(note.links.srt), 'https://s3.kinso.in/vault/字幕.srt');
  assert.equal(matchLedger([note], video), note);
  assert.equal(matchLedger([note, { ...note, path: '/other.md' }], video), null);
  assert.equal(matchLedger([note], { ...video, postTime: '2026-11-30' }), null);
  assert.equal(matchLedger([note], { ...video, title: '完全不同的内容' }), null);
  assert.equal(matchLedger([{ ...note, fm: { ...note.fm, platforms: ['抖音'] } }], video), null);
  assert.equal(ledgerYoutubeState(note), null);
  assert.equal(ledgerYoutubeState({ fm: { youtube: '已发布' } }), '已发布');
});

test('台账以临时文件原子写回，保留 BOM、CRLF、无关字段及正文', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-ledger-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filename = path.join(dir, 'note.md');
  const fixture = await fs.readFile(path.join(fixtures, 'episode.md'), 'utf8');
  const orig = '\uFEFF' + fixture.replace(/\n/g, '\r\n');
  await fs.writeFile(filename, orig);
  const old = await writeLedgerYoutube(filename, { state: '已发布', url: 'https://youtu.be/sample', visibility: 'UNLISTED' });
  assert.deepEqual(old, { youtube: null, youtube_url: null, youtube_visibility: null });
  const expected = orig.replace('\r\n---\r\n', '\r\nyoutube: 已发布\r\nyoutube_url: https://youtu.be/sample\r\nyoutube_visibility: 不公开\r\n---\r\n');
  assert.equal(await fs.readFile(filename, 'utf8'), expected);
  assert.equal(ledgerYoutubeState((await scanLedger([dir]))[0]), '已发布');
  const comment = expected.replace('youtube: 已发布', 'youtube: "草稿"  # 保留');
  await fs.writeFile(filename, comment);
  assert.equal((await writeLedgerYoutube(filename, { state: '已发布' })).youtube, '草稿');
  assert.equal(await fs.readFile(filename, 'utf8'), comment.replace('"草稿"', '已发布'));
  assert.deepEqual(await fs.readdir(dir), ['note.md']);
});
