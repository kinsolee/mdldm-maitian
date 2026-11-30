import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { biliUrl, isBvid } from './bili-source.mjs';
import { requirePackSince } from './config.mjs';
import { ledgerYoutubeState, matchLedger } from './ledger.mjs';
import { getRow, insertRow, RETRYABLE, transition } from './store.mjs';
import { srtToTw, ytDesc, ytTags, ytTitle } from './text.mjs';

const VIDEO = '成片.mp4';
const SUBTITLE = '字幕.zh-TW.srt';
const COVER = '封面/cover-16x9.jpg';
const MAX_ATTEMPTS = 3;
const timeInTaipei = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const errorMessage = (err) => err.stderr?.trim() || err.message;
const alreadyHandled = (row) => row && (!RETRYABLE.includes(row.status)
  || (row.status === 'pack-failed' && row.attempts >= MAX_ATTEMPTS));

export function findCandidates(opsDb, cfg) {
  requirePackSince(cfg);
  return opsDb.prepare(`
    SELECT w.postId AS bvid, w.postTime, w.uid
    FROM works AS w LEFT JOIN yt_sync AS yt ON yt.bvid = w.postId
    WHERE w.platformCode = 'Bili' AND w.uid = ? AND w.postTime >= ?
      AND json_extract(w.record, '$.publishStatus') = 'published'
      AND (yt.bvid IS NULL OR yt.status = ? OR (yt.status = ? AND yt.attempts < ?))
    ORDER BY w.postTime, w.postId
  `).all(cfg.biliUid, cfg.since, ...RETRYABLE, MAX_ATTEMPTS).filter((row) => isBvid(row.bvid));
}

function storedResult(row) {
  return { status: row.status, ...(row.packDir && { packDir: row.packDir }), ...(row.reason && { reason: row.reason }) };
}

async function hashFile(file) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function getCaption(bvid, source, note, file) {
  let ledgerError;
  if (note?.links.srt) {
    try {
      const downloaded = await source.downloadUrl(note.links.srt, file);
      const text = srtToTw(await fs.readFile(downloaded, 'utf8'));
      return { text, source: 'ledger-s3', url: note.links.srt };
    } catch (err) {
      ledgerError = errorMessage(err);
      await fs.rm(file, { force: true });
    }
  }
  const downloaded = await source.tryAiSubtitle(bvid, file);
  if (downloaded) return { text: srtToTw(await fs.readFile(downloaded, 'utf8')), source: 'bili-ai', ledgerError };
  if (ledgerError) throw new Error(`台账字幕无法使用，B 站没有可用的中文字幕：${ledgerError}`);
  return null;
}

async function buildPack(dir, { bvid, url, at, postDate, view, note, cfg, source }) {
  const captionFile = path.join(dir, SUBTITLE);
  const caption = await getCaption(bvid, source, note, captionFile);
  if (!caption) return null;
  await fs.writeFile(captionFile, caption.text, 'utf8');

  const videoFile = path.join(dir, VIDEO);
  const videoUrl = note?.links.mp4 ?? url;
  if (note?.links.mp4) await source.downloadUrl(videoUrl, videoFile);
  else await source.downloadVideo(bvid, videoFile);
  const media = await source.probe(videoFile);
  if (!Number.isFinite(media.durationSec) || Math.abs(media.durationSec - view.durationSec) > 2) {
    throw new Error(`成片时长 ${media.durationSec} 秒与 B 站 ${view.durationSec} 秒相差超过 2 秒`);
  }
  if (!media.faststart || !(media.width > 0 && media.height > 0)) throw new Error('成片未通过 faststart 或分辨率校验');

  const coverSource = path.join(dir, '.bili-cover');
  await fs.mkdir(path.join(dir, '封面'));
  await source.downloadUrl(view.pic, coverSource);
  await source.makeThumb(coverSource, path.join(dir, COVER));
  await fs.rm(coverSource);

  const title = ytTitle(view.title);
  if (!title) throw new Error('清理后的 YouTube 标题为空');
  const tags = ytTags({ biliTags: [...(view.tags ?? []), ...await source.tags(bvid)], title: view.title });
  const publish = {
    version: 1, id: `yt-${bvid}`, name: title, video: VIDEO, durationSec: media.durationSec,
    covers: { '16x9': COVER },
    platforms: { youtube: { title, desc: ytDesc(view.desc, { footer: cfg.descFooter, biliUrl: url }), tags, covers: ['16x9'] } },
    ytsync: { bvid, srt: SUBTITLE, visibility: cfg.visibility, madeForKids: cfg.madeForKids },
  };
  await fs.writeFile(path.join(dir, 'publish.json'), JSON.stringify(publish, null, 2) + '\n');
  const files = {};
  for (const name of [VIDEO, SUBTITLE, COVER, 'publish.json']) files[name] = await hashFile(path.join(dir, name));
  const manifest = {
    version: 1, bvid, generatedAt: at, postTime: postDate,
    bili: { url, title: view.title, durationSec: view.durationSec, cid: view.cid, dimension: view.dimension },
    ledgerPath: note?.path ?? null,
    video: { source: note?.links.mp4 ? 'ledger-s3' : 'yt-dlp', url: videoUrl, ...media, portrait: media.height > media.width },
    subtitle: { source: caption.source, url: caption.url ?? url, language: 'zh-TW', ledgerError: caption.ledgerError },
    cover: { source: 'bili', url: view.pic, width: 1280, height: 720 },
    visibility: cfg.visibility, madeForKids: cfg.madeForKids,
    steps: { view: 'ok', subtitle: 'ok', duration: 'ok', faststart: 'ok', cover: 'ok', tags: 'ok' },
    files,
  };
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return title;
}

export async function packOne(bvid, { db, cfg, rootPath, source, ledger = [], now = Date.now, log = () => {} }) {
  requirePackSince(cfg);
  const url = biliUrl(bvid);
  const current = db && getRow(db, bvid);
  if (alreadyHandled(current)) return storedResult(current);
  const at = new Date(now()).toISOString();
  const details = {};
  let tempDir;
  let completedDir;
  let eligible = false;
  let saved = false;

  async function prepare() {
    const view = await source.view(bvid);
    const postTime = timeInTaipei.format(new Date(view.pubdate * 1000));
    const postDate = postTime.slice(0, 10);
    if (db && (view.uid !== cfg.biliUid || view.published !== true || postDate < cfg.since)) {
      return { status: 'refused', reason: 'B 站作品必须属于指定账号、已发布且发布日期不早于 youtubeSync.since' };
    }
    eligible = true;
    Object.assign(details, { title: view.title, postTime, durationSec: view.durationSec, dimension: view.dimension });
    if (view.durationSec < cfg.minSeconds) return { status: 'short', reason: `时长 ${view.durationSec} 秒，低于 ${cfg.minSeconds} 秒` };

    const note = matchLedger(ledger, { title: view.title, postTime });
    details.ledgerPath = note?.path ?? null;
    if (ledgerYoutubeState(note) === '已发布') return { status: 'ledger-published', reason: '台账已发布' };

    const packDir = path.resolve(rootPath, cfg.packDirPattern.replaceAll('{date}', postDate).replaceAll('{bvid}', bvid));
    if (await fs.lstat(packDir).catch((err) => { if (err.code === 'ENOENT') return null; throw err; })) {
      throw new Error(`上传包目录已存在：${packDir}`);
    }
    await fs.mkdir(rootPath, { recursive: true });
    tempDir = await fs.mkdtemp(path.join(rootPath, '.ytsync-'));
    const title = await buildPack(tempDir, { bvid, url, at, postDate, view, note, cfg, source });
    if (title === null) return { status: 'no-subtitle', reason: '台账和 B 站均无可用中文字幕' };
    await fs.rename(tempDir, packDir);
    tempDir = undefined;
    completedDir = packDir;
    return { status: 'packed', packDir, ytTitle: title, visibility: cfg.visibility };
  }

  try {
    const { status, reason = null, ...patch } = await prepare().catch((err) => ({
      status: 'pack-failed', reason: errorMessage(err), attempts: (current?.attempts ?? 0) + 1,
    }));
    if (!db || !eligible) {
      saved = status === 'packed';
      const result = storedResult({ status, reason, ...patch });
      log({ bvid, ...result });
      return result;
    }
    const values = { ...details, ...patch, reason, updatedAt: at };
    saved = current
      ? transition(db, bvid, [current.status], status, values, reason ?? '')
      : insertRow(db, { bvid, uid: cfg.biliUid, status, ...values, createdAt: at });
    const result = storedResult(getRow(db, bvid));
    log({ bvid, ...result });
    return result;
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
    if (completedDir && !saved) await fs.rm(completedDir, { recursive: true, force: true });
  }
}

export async function scanAndPack(deps) {
  const results = [];
  for (const { bvid } of findCandidates(deps.db, deps.cfg)) results.push({ bvid, ...await packOne(bvid, deps) });
  return results;
}
