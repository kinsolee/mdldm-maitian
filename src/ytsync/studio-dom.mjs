const VISIBILITIES = ['PUBLIC', 'UNLISTED', 'PRIVATE'];
const PRIVACY_GROUP = '#privacy-radios';
const PRIVACY_RADIOS = `${PRIVACY_GROUP} tp-yt-paper-radio-button`;

export const SEL = {
  DIALOG: 'ytcp-uploads-dialog',
  NEXT: '#next-button',
  REVIEW_STEP: 'button[test-id=REVIEW]',
  KIDS_NO: 'tp-yt-paper-radio-button[name=VIDEO_MADE_FOR_KIDS_NOT_MFK]',
  KIDS_YES: 'tp-yt-paper-radio-button[name=VIDEO_MADE_FOR_KIDS_MFK]',
  PRIVACY_GROUP,
  PRIVACY_RADIOS,
  PRIVACY: (v) => VISIBILITIES.includes(v) ? `${PRIVACY_RADIOS}[name=${v}]` : null,
  SCHEDULE_TOGGLE: '#second-container-expand-button',
  SCHEDULE_DATE: '#datepicker-trigger',
  DONE: '#done-button',
  TEXTBOX: '#textbox[contenteditable]',
  MORE: '#toggle-button',
  VIDEO_LANGUAGE: '#language-of-video, #video-language',
  CAPTION_LANGUAGE: '#caption-language',
  LANGUAGE_OPTIONS: 'tp-yt-paper-item, [role=option]',
  CAPTION_ACTIONS: '#subtitles button, ytcp-video-subtitles button, ytcp-subtitles-dialog button',
  CAPTION_ROWS: '#subtitles [data-caption-language], ytcp-video-subtitles [data-caption-language]',
  FILE_INPUT_SRT: 'input[type=file][accept*=srt]',
  FILE_INPUT_VIDEO: 'input[type=file][name=Filedata]',
  VIDEO_LINK: 'a#video-url[href], #video-url a[href], a#video-link[href], #video-link a[href]',
};

export const TEXT = {
  showMore: /^(?:显示更多|顯示更多|Show more)$/i,
  addSubtitles: /^(?:添加字幕|新增字幕|添加|新增|Add subtitles|Add)$/i,
  uploadFile: /^(?:上传文件|上傳檔案|Upload file)$/i,
  withTiming: /^(?:带时间|含時間軸|With timing)$/i,
  cont: /^(?:继续|繼續|Continue)$/i,
  done: /^(?:完成|Done)$/i,
};

export const DONE_LABEL = { PUBLIC: ['发布'], UNLISTED: ['发布', '保存'], PRIVATE: ['保存'] };

const literal = JSON.stringify;
const all = (selector) => `[...d.querySelectorAll(${literal(selector)})]`;
const one = (selector) => `unique(${all(selector)})`;
const shown = (selector) => `unique(${all(selector)}.filter(visible))`;
const enabled = (selector) => `unique(${all(selector)}.filter(clickable))`;
const text = (el) => `(${el})?.innerText.trim() ?? null`;

const inDialog = (body) => `(() => {
  const unique = (nodes) => nodes.length === 1 ? nodes[0] : null;
  const visible = (el) => !!el?.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  const clickable = (el) => visible(el) && !el.disabled && !el.hasAttribute('disabled')
    && el.getAttribute('aria-disabled') !== 'true';
  const checked = (el) => el?.getAttribute('aria-checked') === 'true';
  const d = unique([...document.querySelectorAll(${literal(SEL.DIALOG)})].filter(visible));
  if (!d) return null;
  ${body}
})()`;

const selectedPrivacy = `${all(SEL.PRIVACY_RADIOS)}.filter(checked).map(el => el.getAttribute('name'))`;
const privacyReady = `!!${shown(SEL.PRIVACY_GROUP)}`;
const scheduleOpen = `(${all(SEL.SCHEDULE_DATE)}.some(visible)
  || ${all(SEL.SCHEDULE_TOGGLE)}.some(el => visible(el) && el.getAttribute('aria-expanded') === 'true'))`;
const kidsChecked = `(checked(${one(SEL.KIDS_NO)}) && !${all(SEL.KIDS_YES)}.some(checked))`;
const boxes = `const boxes = ${all(SEL.TEXTBOX)};`;
const title = `boxes.length === 2 ? boxes[0].innerText.trim() : null`;
const desc = `boxes.length === 2 ? boxes[1].innerText : null`;
const captions = `${all(SEL.CAPTION_ROWS)}.map(el => (el.getAttribute('data-caption-language') || el.innerText).trim())`;
export function isStudioVideoId(id) {
  return typeof id === 'string' && /^[\w-]{11}$/u.test(id);
}

// 序列化到页面中执行，链接只能来自当前对话框自己的视频链接字段。
export function videoIdFromLink(href) {
  try {
    const url = new URL(href, 'https://studio.youtube.com');
    if (url.origin === 'https://youtu.be') return url.pathname.match(/^\/([\w-]{11})\/?$/u)?.[1];
    if (url.origin === 'https://www.youtube.com' && url.pathname === '/watch') {
      const id = url.searchParams.get('v');
      return /^[\w-]{11}$/u.test(id ?? '') ? id : null;
    }
    if (url.origin === 'https://studio.youtube.com') return url.pathname.match(/^\/video\/([\w-]{11})(?:\/|$)/u)?.[1];
  } catch { /* 链接未就绪或格式异常 */ }
  return null;
}

const identity = `const videoIdFromLink = ${videoIdFromLink.toString()};
  const links = ${all(SEL.VIDEO_LINK)}.map(el => videoIdFromLink(el.getAttribute('href')));
  const ids = new Set(links.filter(Boolean));
  const videoId = ids.size === 1 && links.every(Boolean) ? [...ids][0] : null;`;
const collectFields = `${identity} ${boxes}
  const got = { videoId, title: ${title}, desc: ${desc}, kids: ${kidsChecked},
    privacy: ${privacyReady} ? ${selectedPrivacy} : [], scheduleOpen: ${scheduleOpen}, captions: ${captions} };`;

function readBackDiffs(got, want) {
  const normal = (s) => typeof s === 'string' ? s.replace(/\r\n?/gu, '\n').trim() : null;
  const diffs = [];
  if (!want.videoId || got.videoId !== want.videoId) diffs.push('Studio 视频 ID 不一致');
  if (!normal(want.title) || got.title !== normal(want.title)) diffs.push('标题不一致');
  if (typeof want.desc !== 'string' || normal(got.desc) !== normal(want.desc)) diffs.push('简介全文不一致');
  if (!got.kids || want.madeForKids !== false) diffs.push('非儿童选项回读不一致');
  if (got.privacy.length !== 1 || got.privacy[0] !== want.visibility) diffs.push('公开范围不一致');
  if (got.scheduleOpen) diffs.push('定时已展开');
  if (!got.captions.includes(want.captionLanguage)) diffs.push('字幕语言不一致');
  return diffs;
}

const compare = (want) => `${collectFields}
  const diffs = (${readBackDiffs.toString()})(got, ${literal(want)});`;
const buttonState = `{ const b = ${shown(SEL.DONE)};
  return { label: ${text('b')}, enabled: clickable(b) };
}`;

export const expr = {
  probe: () => {
    const selectors = Object.fromEntries(Object.entries(SEL).filter(([, selector]) => typeof selector === 'string'));
    for (const visibility of VISIBILITIES) selectors[`PRIVACY_${visibility}`] = SEL.PRIVACY(visibility);
    return `(() => ({ url: location.href, selectors: Object.fromEntries(Object.entries(${literal(selectors)})
      .map(([name, sel]) => [name, document.querySelectorAll(sel).length])) }))()`;
  },
  dialog: () => inDialog('return true;'),
  videoId: () => inDialog(`${identity} return videoId;`),
  target: (selector) => inDialog(`return ${enabled(selector)};`),
  more: () => inDialog(`const b = ${enabled(SEL.MORE)};
    return ${TEXT.showMore}.test(${text('b')} ?? '') ? b : null;`),
  label: (selector) => inDialog(`return ${text(shown(selector))};`),
  languageOption: (label) => inDialog(`return unique(${all(SEL.LANGUAGE_OPTIONS)}.filter(
    el => clickable(el) && el.innerText.trim() === ${literal(label)}));`),
  captionAction: (action) => inDialog(`return unique(${all(SEL.CAPTION_ACTIONS)}.filter(
    el => clickable(el) && ${TEXT[action]}.test(el.innerText.trim())));`),
  captionFile: () => inDialog(`return ${one(SEL.FILE_INPUT_SRT)};`),
  kidsChecked: () => inDialog(`return ${kidsChecked};`),
  privacyReady: () => inDialog(`return ${privacyReady};`),
  privacyChecked: (v) => inDialog(`const selected = ${selectedPrivacy};
    return ${privacyReady} && selected.length === 1 && selected[0] === ${literal(v)};`),
  scheduleOpen: () => inDialog(`return ${scheduleOpen};`),
  captionRows: () => inDialog(`return ${captions};`),
  dialogTitle: () => inDialog(`${boxes} return ${title};`),
  dialogDesc: () => inDialog(`${boxes} return ${desc};`),
  doneState: () => inDialog(buttonState),
  readBack: (want) => inDialog(`${compare(want)} return { ok: diffs.length === 0, diffs };`),
  submit: (want) => inDialog(`
    const submitted = Symbol.for('maitian.ytsync.submitted');
    if (d[submitted]) return { clicked: false, reason: '这个上传对话框已经点过提交' };
    ${compare(want)}
    if (diffs.length) return { clicked: false, reason: diffs.join('；') };
    const b = ${shown(SEL.DONE)};
    const label = ${text('b')};
    if (!clickable(b)) return { clicked: false, reason: '提交按钮不可点' };
    if (!${literal(DONE_LABEL[want.visibility])}.includes(label)) return { clicked: false, reason: '提交按钮文字不符：' + label };
    d[submitted] = true;
    b.click();
    return { clicked: true };
  `),
};
