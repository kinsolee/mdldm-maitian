import { resolve } from 'node:path';
import { DONE_LABEL, SEL, expr } from './studio-dom.mjs';

const fail = (reason) => ({ ok: false, reason });
const ok = { ok: true };

async function waitFor(cdp, tab, expression) {
  for (let i = 0; i < 12; i++) {
    if (await cdp.evaluate(tab, expression)) return true;
    if (i < 11) await cdp.sleep(400);
  }
  return false;
}

async function clickWhenReady(cdp, tab, target) {
  return await waitFor(cdp, tab, `Boolean(${target})`) && await cdp.click(tab, target);
}

async function chooseLanguage(cdp, tab, selector, label) {
  if (typeof label !== 'string' || !label.trim()) return false;
  const current = expr.label(selector);
  if (await cdp.evaluate(tab, current) === label) return true;
  if (!await clickWhenReady(cdp, tab, expr.target(selector))) return false;
  if (!await clickWhenReady(cdp, tab, expr.languageOption(label))) return false;
  return waitFor(cdp, tab, `${current} === ${JSON.stringify(label)}`);
}

export async function setVideoLanguage(cdp, tab, label) {
  try {
    if (!await cdp.evaluate(tab, expr.dialog())) return fail('找不到 YouTube 上传对话框');
    if (await cdp.evaluate(tab, expr.label(SEL.VIDEO_LANGUAGE)) === null
      && await cdp.evaluate(tab, `Boolean(${expr.more()})`)) await cdp.click(tab, expr.more());
    return await chooseLanguage(cdp, tab, SEL.VIDEO_LANGUAGE, label)
      ? ok : fail(`视频语言未设为「${label}」`);
  } catch (error) {
    return fail(`设置视频语言失败：${error.message}`);
  }
}

export async function uploadCaptions(cdp, tab, srtPath, label) {
  try {
    if (typeof srtPath !== 'string' || !srtPath.trim()) return fail('缺少字幕文件路径');
    if (!await clickWhenReady(cdp, tab, expr.captionAction('addSubtitles'))) return fail('找不到添加字幕入口');
    if (!await chooseLanguage(cdp, tab, SEL.CAPTION_LANGUAGE, label)) return fail(`字幕语言未设为「${label}」`);
    for (const [action, reason] of [
      ['uploadFile', '找不到上传字幕文件按钮'],
      ['withTiming', '找不到带时间的字幕选项'],
      ['cont', '找不到字幕上传的继续按钮'],
    ]) {
      if (!await clickWhenReady(cdp, tab, expr.captionAction(action))) return fail(reason);
    }
    const input = expr.captionFile();
    if (!await waitFor(cdp, tab, `Boolean(${input})`)) return fail('找不到 SRT 文件输入框');
    await cdp.setFiles(tab, input, [resolve(srtPath)]);
    if (!await clickWhenReady(cdp, tab, expr.captionAction('done'))) return fail('找不到字幕的完成按钮');
    return await waitFor(cdp, tab, `(${expr.captionRows()})?.includes(${JSON.stringify(label)})`)
      ? ok : fail(`字幕列表没读到「${label}」`);
  } catch (error) {
    return fail(`上传字幕失败：${error.message}`);
  }
}

export async function setNotMadeForKids(cdp, tab) {
  try {
    const checked = expr.kidsChecked();
    if (await cdp.evaluate(tab, checked)) return ok;
    if (!await clickWhenReady(cdp, tab, expr.target(SEL.KIDS_NO))) return fail('找不到非儿童选项');
    return await waitFor(cdp, tab, checked) ? ok : fail('非儿童选项回读不一致');
  } catch (error) {
    return fail(`设置非儿童选项失败：${error.message}`);
  }
}

async function openVisibility(cdp, tab) {
  const ready = expr.privacyReady();
  if (await cdp.evaluate(tab, ready)) return true;
  const review = expr.target(SEL.REVIEW_STEP);
  if (await cdp.evaluate(tab, `Boolean(${review})`)) {
    return await cdp.click(tab, review) && await waitFor(cdp, tab, ready);
  }
  const next = expr.target(SEL.NEXT);
  for (let i = 0; i < 3; i++) {
    if (!await waitFor(cdp, tab, `${ready} || Boolean(${next})`)) return false;
    if (await cdp.evaluate(tab, ready)) return true;
    if (!await cdp.click(tab, next)) return false;
    await cdp.sleep(400);
  }
  return waitFor(cdp, tab, ready);
}

export async function setVisibility(cdp, tab, v) {
  const selector = SEL.PRIVACY(v);
  if (!selector) return fail(`不支持的公开范围「${v}」`);
  try {
    if (!await openVisibility(cdp, tab)) return fail('没进入公开范围步骤');
    if (await cdp.evaluate(tab, expr.scheduleOpen())) return fail('定时已展开');
    const checked = expr.privacyChecked(v);
    if (!await cdp.evaluate(tab, checked)) {
      if (!await clickWhenReady(cdp, tab, expr.target(selector))) return fail(`找不到公开范围「${v}」`);
      if (!await waitFor(cdp, tab, checked)) return fail(`公开范围回读不一致，应为「${v}」`);
    }
    return await cdp.evaluate(tab, expr.scheduleOpen()) ? fail('定时已展开') : ok;
  } catch (error) {
    return fail(`设置公开范围失败：${error.message}`);
  }
}

export async function readBack(cdp, tab, want) {
  let got;
  try {
    got = await cdp.evaluate(tab, expr.readBack());
  } catch (error) {
    return { ok: false, diffs: [`读取上传对话框失败：${error.message}`] };
  }
  if (!got) return { ok: false, diffs: ['找不到 YouTube 上传对话框'] };
  const diffs = [];
  if (typeof want.title !== 'string' || !want.title.trim() || got.title !== want.title.trim()) diffs.push('标题不一致');
  if (typeof want.desc !== 'string' || got.desc === null || got.desc.split('\n').length !== want.desc.split('\n').length) diffs.push('简介行数不一致');
  if (!got.kids || (want.madeForKids ?? false) !== false) diffs.push('非儿童选项回读不一致');
  if (got.privacy.length !== 1 || got.privacy[0] !== want.visibility) diffs.push('公开范围不一致');
  if (got.scheduleOpen) diffs.push('定时已展开');
  if (!got.captions.includes(want.captionLanguage)) diffs.push('字幕语言不一致');
  return { ok: diffs.length === 0, diffs };
}

export async function submit(cdp, tab, v) {
  if (!Object.hasOwn(DONE_LABEL, v)) return { clicked: false, reason: `不支持的公开范围「${v}」` };
  return await cdp.evaluate(tab, expr.submit(v)) ?? { clicked: false, reason: '找不到 YouTube 上传对话框' };
}
