import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ensureWorksTables, saveCollected } from '../../src/ops/works-db.mjs';
import { loadYtSyncConfig } from '../../src/ytsync/config.mjs';
import { scanLedger } from '../../src/ytsync/ledger.mjs';
import { packOne } from '../../src/ytsync/pack.mjs';
import { ensureYtSyncTables, getRow } from '../../src/ytsync/store.mjs';
import { makeFakeCdp } from './fake-cdp.mjs';

export const bv = (n = 1) => 'BV' + String(n).padStart(10, '0');
export const published = { videoId: 'fake-video1', visibility: 'UNLISTED', published: true };

const date = (bvid) => `2026-12-${bvid.slice(-2)}`;
const title = (bvid) => `测试视频 ${bvid.slice(-2)}`;

export async function makeUploadFixture(t, { config = {}, mode, rows = [[]], batchError } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ytsync-upload-'));
  const rootPath = path.join(dir, 'packs');
  const ledgerDir = path.join(dir, 'ledger');
  await fs.mkdir(ledgerDir);

  const db = new DatabaseSync(':memory:');
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  ensureWorksTables(db);
  ensureYtSyncTables(db);
  const cfg = loadYtSyncConfig({ youtubeSync: { upload: true, since: '2026-12-01', ledgerDirs: [ledgerDir], ...config } });
  const calls = { driver: [], titles: [], notifications: [], sleeps: [], downloads: [], transitions: [] };
  const cdp = makeFakeCdp(mode);
  cdp.sleep = async (ms) => { calls.sleeps.push(ms); };
  const tab = 7;
  const seed = {
    db, cfg, rootPath, cdp,
    drv: {
      async ensure() { calls.driver.push('ensure'); },
      async checkLogin(ids) {
        assert.deepEqual(ids, ['youtube']);
        calls.driver.push('checkLogin');
        return { youtube: { ok: true } };
      },
      async runBatch(project, ids, onState) {
        assert.deepEqual(ids, ['youtube']);
        const { data, dir } = project;
        assert.equal(path.isAbsolute(dir), false);
        const row = getRow(db, data.ytsync.bvid);
        assert.equal(row.status, 'uploading');
        assert.equal(path.join(rootPath, dir), row.packDir);
        assert.equal(Object.hasOwn(data, 'schedule'), false);
        calls.driver.push(['runBatch', data.ytsync.bvid]);
        if (batchError) throw batchError;
        const yt = data.platforms.youtube;
        await cdp.evaluate(tab, `(() => {
          const [title, desc] = document.querySelectorAll('#textbox[contenteditable]');
          if (title && desc) {
            title.textContent = ${JSON.stringify(yt.title)};
            desc.textContent = ${JSON.stringify(yt.desc)};
          }
        })()`);
        const state = { id: 'youtube', status: '待你发布', tabId: tab };
        onState(state);
        return [state];
      },
      async adoptTabs(re) {
        assert.ok(re.test('https://studio.youtube.com/channel/test'));
        assert.ok(!re.test('https://example.test/studio.youtube.com'));
        calls.driver.push('adoptTabs');
        return [tab];
      },
    },
    async searchStudio(_driver, ytTitle) {
      calls.titles.push(ytTitle);
      const page = rows[Math.min(calls.titles.length, rows.length) - 1];
      return page ? { status: 'complete', rows: page.map((row) => ({ title: ytTitle, ...row })) } : { status: 'unknown' };
    },
    notify: async (message) => { calls.notifications.push(message); },
    log: (entry) => { calls.transitions.push(entry); },
    now: () => Date.parse('2026-12-03T12:00:00+08:00'),
    ledger: [],
    source: {
      async view(bvid) {
        return {
          title: title(bvid), durationSec: 180, cid: 1, desc: '第一行\n第二行', uid: cfg.biliUid, published: true,
          pic: 'https://example.test/cover.jpg', pubdate: Date.parse(`${date(bvid)}T12:00:00+08:00`) / 1000,
        };
      },
      tags: async () => [],
      async downloadVideo(bvid, file) {
        calls.downloads.push(bvid);
        await fs.writeFile(file, 'test video');
      },
      async downloadUrl(_url, file) { await fs.writeFile(file, 'test cover'); return file; },
      async tryAiSubtitle(_bvid, file) {
        await fs.writeFile(file, '1\n00:00:01,000 --> 00:00:03,000\n第一行\n');
        return file;
      },
      makeThumb: (input, output) => fs.copyFile(input, output),
      probe: async () => ({ durationSec: 180, width: 1920, height: 1080, faststart: true }),
    },
  };
  return {
    deps: seed, db, dir, calls,
    batches: () => calls.driver.filter(Array.isArray).map(([, bvid]) => bvid),
    probe: () => cdp.evaluate(tab, 'window.__probe()'),
    async note(bvid, state, platforms = 'platforms: [B站]') {
      const file = path.join(ledgerDir, bvid + '.md');
      const content = `---\ntitle: 口播视频：${title(bvid)}\npublished: ${date(bvid)}\n${platforms}\n${state ? `youtube: ${state}\n` : ''}---\n正文原封保留。\n`;
      await fs.writeFile(file, content);
      return file;
    },
    async pack(bvid) {
      const ledger = await scanLedger(cfg.ledgerDirs);
      return packOne(bvid, { ...seed, ledger });
    },
    works(...ids) {
      saveCollected(db, { runId: 'works', platformCode: 'Bili', uid: cfg.biliUid, at: '2026-12-03', account: {},
        posts: ids.map((id) => ({ postId: id, postTime: date(id), publishStatus: 'published' })),
      });
    },
  };
}
