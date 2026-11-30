import fs from 'node:fs/promises';
import path from 'node:path';
import { LEDGER_CONFLICT, ledgerYoutubeState, matchLedger, scanLedger, writeLedgerYoutube } from './ledger.mjs';
import { scanAndPack } from './pack.mjs';
import { getRow, listRows, transition } from './store.mjs';
import { expr, isStudioVideoId } from './studio-dom.mjs';
import { searchStudio } from './studio-list.mjs';
import { readBack, setNotMadeForKids, setVideoLanguage, setVisibility, submit, uploadCaptions } from './studio-steps.mjs';

const STUDIO = /^https:\/\/studio\.youtube\.com(?:\/|$)/;
const POLL_MS = 30_000;
const READBACK_MS = 180_000;
const BATCH_TIMEOUT_MS = 4 * 60 * 60_000;
const FILLED = new Set(['filled', '待你发布', '已填写']);

const reasonResult = (status, reason) => ({ status, reason });
const rowResult = (row) => ({
  status: row.status, ...(row.reason && { reason: row.reason }), ...(row.ytUrl && { url: row.ytUrl }),
});
const currentResult = (db, bvid) => {
  const row = getRow(db, bvid);
  return row ? rowResult(row) : reasonResult('refused', '没有这个 BV 的上传包');
};
const timestamp = (deps) => new Date((deps.now ?? Date.now)()).toISOString();

export function requireUploadEnabled(cfg) {
  if (cfg.upload !== true) throw new Error('youtubeSync.upload=false，已拒绝上传或提交');
}

function move(deps, bvid, from, status, patch, detail = patch.reason ?? '') {
  const changed = transition(deps.db, bvid, [from], status, { ...patch, updatedAt: timestamp(deps) }, detail);
  if (changed) deps.log?.({ bvid, status, ...patch });
  return changed;
}

async function warn(deps, bvid, reason) {
  try {
    await deps.notify?.(`⚠️ YouTube 同步 ${bvid}\n${reason}`);
  } catch (err) {
    deps.log?.({ bvid, warning: `飞书通知失败：${err.message}` });
  }
}

async function hold(deps, bvid, from, status, reason) {
  if (move(deps, bvid, from, status, { reason })) await warn(deps, bvid, reason);
  return currentResult(deps.db, bvid);
}

const inside = (relative) => relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);

async function packFile(dir, relative) {
  if (typeof relative !== 'string' || !inside(relative) || relative.split(/[\\/]/u).includes('..')) {
    throw new Error('上传包文件路径无效');
  }
  const target = await fs.realpath(path.join(dir, relative));
  if (!inside(path.relative(dir, target)) || !(await fs.stat(target)).isFile()) throw new Error('上传包文件不在包内');
  return target;
}

async function loadPack(row, { rootPath, cfg }) {
  if (!row.packDir || !rootPath) throw new Error('缺少上传包目录或 rootPath');
  const dir = path.relative(rootPath, row.packDir);
  const actualDir = await fs.realpath(row.packDir);
  if (!inside(dir) || !inside(path.relative(await fs.realpath(rootPath), actualDir))) throw new Error('上传包不在 rootPath 下');
  const data = JSON.parse(await fs.readFile(await packFile(actualDir, 'publish.json'), 'utf8'));
  const yt = data.platforms?.youtube;
  const { bvid, srt, visibility, madeForKids } = data.ytsync ?? {};
  if (data.id !== `yt-${row.bvid}` || bvid !== row.bvid || Object.hasOwn(data, 'schedule') || yt?.skip
    || typeof yt?.title !== 'string' || !yt.title.trim() || typeof yt.desc !== 'string'
    || (row.ytTitle && row.ytTitle !== yt.title) || madeForKids !== false || visibility !== cfg.visibility) {
    throw new Error('上传包的 BV、标题、定时或公开范围与当前任务不一致');
  }
  const srtPath = await packFile(actualDir, srt);
  await packFile(actualDir, yt.video || data.video);
  for (const key of yt.covers ?? []) await packFile(actualDir, data.covers?.[key]);
  return {
    project: { dir, data }, srtPath,
    want: { title: yt.title, desc: yt.desc, madeForKids, visibility, captionLanguage: cfg.captionLanguage },
  };
}

async function freshNote(row, deps) {
  const notes = await (deps.readLedger ?? scanLedger)(deps.cfg.ledgerDirs);
  // 有原笔记时也要重新匹配，避免改名、搬档或出现并列后误写。
  return matchLedger(notes, row);
}

function publishedRow(rows, visibility) {
  if (rows.length !== 1) return null;
  const [row] = rows;
  const allowed = visibility ? [visibility] : ['PUBLIC', 'UNLISTED'];
  if (row.published !== true || !isStudioVideoId(row.videoId) || !allowed.includes(row.visibility)) return null;
  return { visibility: row.visibility, url: `https://youtu.be/${row.videoId}`, videoId: row.videoId };
}

async function exactTitleRows(deps, title, signal) {
  const found = await (deps.searchStudio ?? searchStudio)(deps.drv, title, signal ? { signal } : undefined);
  if (found?.status !== 'complete' || !Array.isArray(found.rows)
    || found.rows.some((row) => typeof row?.title !== 'string' || !row.title)) return null;
  return found.rows.filter((row) => row.title === title);
}

async function markUploaded(deps, row, from, { url, visibility, videoId }) {
  if (!move(deps, row.bvid, from, 'uploaded', { ytUrl: url, visibility, studioVideoId: videoId, reason: null })) {
    return currentResult(deps.db, row.bvid);
  }
  // 先持久化 Studio 回读；台账失败也不能把视频变回可上传状态。
  let note;
  let reason = null;
  let detail;
  try {
    note = await freshNote(row, deps);
    if (!note) reason = '台账没匹配上';
    else if (ledgerYoutubeState(note) !== '已发布') {
      const old = await (deps.writeLedger ?? writeLedgerYoutube)(note.path, { state: '已发布', url, visibility });
      detail = { ledgerPath: note.path, old };
    }
  } catch (err) {
    reason = err.message === LEDGER_CONFLICT ? LEDGER_CONFLICT : `视频已回读，台账写回失败：${err.message}`;
  }
  if (detail || reason || note?.path !== row.ledgerPath) {
    move(deps, row.bvid, 'uploaded', 'uploaded', { ledgerPath: note?.path ?? row.ledgerPath, reason }, detail ?? reason ?? '');
  }
  if (reason && reason !== '台账没匹配上') await warn(deps, row.bvid, reason);
  return currentResult(deps.db, row.bvid);
}

async function recordSteps(deps, row, tab, { srtPath, want }) {
  const archive = path.join(row.packDir, '发布档案');
  await fs.mkdir(archive, { recursive: true });
  const { cdp, cfg } = deps;
  const steps = [
    () => setVideoLanguage(cdp, tab, cfg.videoLanguage),
    () => uploadCaptions(cdp, tab, srtPath, want.captionLanguage),
    () => setNotMadeForKids(cdp, tab),
    () => setVisibility(cdp, tab, want.visibility),
    () => readBack(cdp, tab, want),
  ];
  for (const [index, step] of steps.entries()) {
    const result = await step();
    try {
      await fs.writeFile(path.join(archive, `step-${index + 1}.jpg`), await cdp.screenshot(tab));
    } catch (err) {
      if (result.ok) throw new Error(`步骤 ${index + 1} 截图失败：${err.message}`);
      deps.log?.({ bvid: row.bvid, warning: `步骤 ${index + 1} 截图失败：${err.message}` });
    }
    if (!result.ok) return result.reason ?? result.diffs.join('；');
  }
  return null;
}

async function pollPublished(deps, want) {
  const signal = AbortSignal.timeout(READBACK_MS);
  for (let i = 0; i < READBACK_MS / POLL_MS && !signal.aborted; i++) {
    const rows = await beforeDeadline(signal, () => exactTitleRows(deps, want.title, signal)).catch(() => null);
    const published = rows && publishedRow(rows.filter((row) => row.videoId === want.videoId), want.visibility);
    if (published) return published;
    if (i + 1 < READBACK_MS / POLL_MS && !signal.aborted) {
      await beforeDeadline(signal, () => deps.cdp.sleep(POLL_MS));
    }
  }
  return null;
}

async function beforeDeadline(signal, fn) {
  if (signal.aborted) return null;
  let onTimeout;
  try {
    const deadline = new Promise((resolve) => {
      onTimeout = () => resolve(null);
      signal.addEventListener('abort', onTimeout, { once: true });
    });
    return await Promise.race([deadline, fn()]);
  } finally {
    if (onTimeout) signal.removeEventListener('abort', onTimeout);
  }
}

async function finishUpload(deps, row, tab, want) {
  let result;
  let published;
  try {
    result = await submit(deps.cdp, tab, want);
    if (result.clicked === true) published = await pollPublished(deps, want);
  } catch (err) {
    return hold(deps, row.bvid, 'uploading', 'failed-unknown', `提交或回读结果不明，请人工核对 Studio：${err.message}`);
  }
  if (result.clicked === false && result.reason !== '这个上传对话框已经点过提交') {
    return hold(deps, row.bvid, 'uploading', 'filled', result.reason ?? '提交按钮未点击');
  }
  if (!published) return hold(deps, row.bvid, 'uploading', 'failed-unknown', '提交结果未回读到唯一、符合公开范围且有链接的 Studio 行，请人工核对');
  return markUploaded(deps, row, 'uploading', published);
}

export async function uploadOne(bvid, deps) {
  const { db, cfg } = deps;
  requireUploadEnabled(cfg);
  const row = getRow(db, bvid);
  if (row?.status !== 'packed') return currentResult(db, bvid);

  const note = await freshNote(row, deps);
  if (ledgerYoutubeState(note) === '已发布') {
    move(deps, bvid, 'packed', 'ledger-published', { reason: '台账已发布', ledgerPath: note.path });
    return currentResult(db, bvid);
  }
  const bundle = await loadPack(row, deps);
  if (deps.loadUpload) deps = { ...deps, ...await deps.loadUpload() };
  const { drv, cdp } = deps;
  await drv.ensure();
  const login = await drv.checkLogin(['youtube']);
  if (login?.youtube?.ok !== true) {
    const reason = `YouTube 未确认登录：${login?.youtube?.reason ?? '请检查专用 Chrome'}`;
    await warn(deps, bvid, reason);
    return reasonResult('packed', reason);
  }

  const rows = await exactTitleRows(deps, bundle.want.title).catch(() => null);
  if (!rows) {
    const reason = 'Studio 查重结果不可用，保留上传包，请人工核对';
    await warn(deps, bvid, reason);
    return reasonResult('packed', reason);
  }
  if (rows.length) {
    const published = publishedRow(rows);
    if (published) return markUploaded(deps, row, 'packed', published);
    move(deps, bvid, 'packed', 'exists', { reason: `Studio 有 ${rows.length} 条匹配标题的记录` });
    return currentResult(db, bvid);
  }

  if (!move(deps, bvid, 'packed', 'uploading', { reason: null })) return currentResult(db, bvid);
  let tab;
  let states;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), deps.batchTimeoutMs ?? BATCH_TIMEOUT_MS);
  try {
    states = await beforeDeadline(deadline.signal, () => drv.runBatch(bundle.project, ['youtube'], () => {},
      () => void warn(deps, bvid, '上传插件未响应，请检查 Studio')));
  } catch (err) {
    return hold(deps, bvid, 'uploading', 'failed-unknown', `插件上传结果不明，请人工核对 Studio：${err.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (deadline.signal.aborted) {
    deps.onBatchTimeout?.();
    const result = await hold(deps, bvid, 'uploading', 'failed-unknown', '插件上传超过总时限（4 小时），请人工核对 Studio');
    return { ...result, batchTimedOut: true };
  }
  try {
    const items = Array.isArray(states) ? states.filter((s) => s?.id === 'youtube') : [];
    const state = items.length === 1 ? items[0] : null;
    tab = state?.tabId;
    if (!FILLED.has(state?.status) || !Number.isSafeInteger(tab) || tab <= 0) {
      throw new Error(`插件未返回单个已填好页面（${state?.status ?? '未知状态'}）`);
    }
    bundle.want.videoId = await cdp.evaluate(tab, expr.videoId());
    if (!isStudioVideoId(bundle.want.videoId)) throw new Error('没有读到唯一的 Studio 视频 ID');
    if (!move(deps, bvid, 'uploading', 'uploading', { studioVideoId: bundle.want.videoId }, '绑定 Studio 视频 ID')) {
      return currentResult(db, bvid);
    }
  } catch (err) {
    return hold(deps, bvid, 'uploading', 'failed-unknown', `插件上传结果不明，请人工核对 Studio：${err.message}`);
  }

  let reason;
  try {
    reason = await recordSteps(deps, row, tab, bundle);
  } catch (err) {
    reason = err.message;
  }
  if (reason) return hold(deps, bvid, 'uploading', 'filled', reason);
  if (deps.stopBeforeSubmit) {
    move(deps, bvid, 'uploading', 'filled', { reason: '按 --stop-before-submit 停在提交前' });
    return currentResult(db, bvid);
  }
  return finishUpload(deps, row, tab, bundle.want);
}

export async function submitFilled(bvid, deps) {
  const { db, cfg } = deps;
  requireUploadEnabled(cfg);
  const row = getRow(db, bvid);
  if (row?.status !== 'filled') return currentResult(db, bvid);
  if (!isStudioVideoId(row.studioVideoId)) {
    return hold(deps, bvid, 'filled', 'filled', '上传记录没有绑定 Studio 视频 ID，请人工核对');
  }
  const { want } = await loadPack(row, deps);
  want.videoId = row.studioVideoId;
  if (deps.loadUpload) deps = { ...deps, ...await deps.loadUpload() };
  const { drv, cdp } = deps;
  await drv.ensure();
  const dialogs = [];
  for (const tab of await drv.adoptTabs(STUDIO)) {
    if (await cdp.evaluate(tab, expr.dialog())) dialogs.push(tab);
  }
  if (dialogs.length !== 1) return hold(deps, bvid, 'filled', 'filled', `Studio 上传对话框有 ${dialogs.length} 个，必须恰好 1 个`);
  const [tab] = dialogs;
  const check = await readBack(cdp, tab, want);
  if (!check.ok) return hold(deps, bvid, 'filled', 'filled', check.diffs.join('；'));
  if (!move(deps, bvid, 'filled', 'uploading', { reason: null }, '人工提交前认领')) return currentResult(db, bvid);
  return finishUpload(deps, row, tab, want);
}

export async function runOnce(deps) {
  const packed = await scanAndPack(deps);
  const uploads = [];
  if (deps.cfg.upload !== true) return { packed, uploads };
  const ready = listRows(deps.db, { status: 'packed' }).slice(0, deps.cfg.maxPerRun);
  if (!ready.length) return { packed, uploads };
  for (const { bvid } of ready) {
    let result;
    try {
      result = await uploadOne(bvid, deps);
    } catch (err) {
      const current = currentResult(deps.db, bvid);
      const reason = `处理上传条目失败：${err.message}`;
      await warn(deps, bvid, reason);
      result = { ...current, reason };
    }
    uploads.push({ bvid, ...result });
    if (result.batchTimedOut) break; // 旧批次的插件调用可能尚未退出。
  }
  return { packed, uploads };
}
