import { videoIdFromLink } from './studio-dom.mjs';

const STUDIO = 'https://studio.youtube.com/';
const UNKNOWN = Object.freeze({ status: 'unknown' });
const FILTER = 'ytcp-filter-chip-bar';
const NEXT = '#navigate-after, #next-page-button';
const PREV = '#navigate-before, #previous-page-button';
const input = `${FILTER} input`;

const listExpression = (body) => `(() => {
  const visible = el => !!el?.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  const find = (selector, root = document) => {
    const elements = [...root.querySelectorAll(selector)].filter(visible);
    return elements.length === 1 ? elements[0] : null;
  };
  const enabled = el => !!el && !el.disabled && !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true';
  const text = el => el?.innerText?.trim() ?? '';
  const videoIdFromLink = ${videoIdFromLink.toString()};
  ${body}
})()`;

const filterControl = listExpression(`
  const button = find('${FILTER} #filter-button');
  const field = find('${input}');
  return enabled(button) ? button : enabled(field) ? field : null;
`);

const chooseTitleFilter = listExpression(`
  const choices = [...document.querySelectorAll('${FILTER} tp-yt-paper-item, ${FILTER} [role=option]')]
    .filter(el => visible(el) && /^(?:标题|標題|Title)(?:包含| contains)?$/iu.test(text(el)));
  if (choices.length !== 1 || !enabled(choices[0])) return false;
  choices[0].click();
  return true;
`);

function applyTitleFilter(title) {
  return listExpression(`
    const field = find(${JSON.stringify(input)});
    if (!enabled(field)) return false;
    const value = ${JSON.stringify(title)};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    const form = field.closest('${FILTER}');
    const apply = find('#apply-button', form);
    if (enabled(apply)) apply.click();
    else field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, composed: true }));
    return true;
  `);
}

function resultPage(title) {
  return listExpression(String.raw`
    const expected = ${JSON.stringify(title)};
    const filters = [...document.querySelectorAll('${FILTER} ytcp-chip, ${FILTER} ytcp-filter-chip')].filter(visible);
    const filterValue = text(filters[0]).replace(/^(?:标题|標題|Title)(?:\s*(?:包含|contains))?\s*[:：]\s*/iu, '');
    const filtered = filters.length === 1 && (filterValue === expected || filterValue === '"' + expected + '"');
    const section = find('ytcp-video-section');
    if (!section || [...section.querySelectorAll('tp-yt-paper-spinner[active], [aria-busy=true]')].some(visible)
      || section.getAttribute('aria-busy') === 'true') return null;
    const empty = find('#empty-state, ytcp-video-section-empty-state, ytcp-empty-state', section);
    const noResults = /^(?:没有找到视频|未找到视频|没有结果|找不到影片|沒有結果|No videos found|No results found|No results)[。.]?$/iu.test(text(empty));
    const nodes = [...section.querySelectorAll('ytcp-video-row')].filter(visible);
    if (noResults && !nodes.length) return { filtered, rows: [], more: false, range: [0, 0, 0] };
    const next = find('${NEXT}', section);
    const prev = find('${PREV}', section);
    const range = (text(find('#page-info, #page-range', section)).match(/\d+(?:[,，]\d{3})*/gu) ?? [])
      .map(n => Number(n.replace(/[,，]/gu, '')));
    if (!nodes.length || !next || !prev || range.length !== 3) return null;
    const [first, last, total] = range;
    if (first < 1 || last > total || last - first + 1 !== nodes.length
      || enabled(prev) !== (first > 1) || enabled(next) !== (last < total)) return null;
    const rows = [];
    for (const node of nodes) {
      const label = find('#video-title', node);
      const title = text(label);
      const state = text(find('.tablecell-visibility', node));
      const date = text(find('.tablecell-date', node));
      const progress = text(find('#upload-progress, ytcp-video-upload-progress', node));
      const vis = { '公开': 'PUBLIC', '公開': 'PUBLIC', 'Public': 'PUBLIC', '不公开': 'UNLISTED',
        '不公開': 'UNLISTED', '未列出': 'UNLISTED', 'Unlisted': 'UNLISTED', '私享': 'PRIVATE',
        '私人': 'PRIVATE', '非公開': 'PRIVATE', 'Private': 'PRIVATE' };
      const visibility = Object.hasOwn(vis, state) ? vis[state] : null;
      const draft = /^(?:草稿|Draft)$/iu.test(state);
      if (!title || !state) return null;
      const links = [...label.querySelectorAll('a[href]'),
        ...node.querySelectorAll('a#thumbnail[href], #thumbnail a[href], a#video-link[href], #video-link a[href]')];
      if (label.matches('a[href]')) links.push(label);
      const ids = new Set(links.map(a => videoIdFromLink(a.getAttribute('href'))).filter(Boolean));
      if (ids.size > 1 || (!ids.size && !draft)) return null;
      const [videoId = null] = ids;
      const published = !!visibility && !/草稿|定时|預定|预定|已安排|待处理|处理中|處理中|首播|scheduled|draft|processing|pending|premiere|uploading/iu.test(state + ' ' + date + ' ' + progress);
      rows.push({ title, videoId, visibility, published });
    }
    return { filtered, rows, more: last < total, range };
  `);
}

async function waitFor(drv, read, signal) {
  for (let i = 0; i < 12 && !signal.aborted; i++) {
    const found = await read();
    if (found) return found;
    if (i < 11) await drv.sleep(5_000);
  }
  return null;
}

export async function searchStudio(drv, title, { signal = AbortSignal.timeout(60_000) } = {}) {
  try {
    return await drv.withTab(STUDIO, async (tab) => {
      const evaluate = (source) => signal.aborted ? null : drv.evaluate(tab, source);
      const channel = await waitFor(drv, () => evaluate(`location.origin === 'https://studio.youtube.com'
        && location.pathname.match(/^\\/channel\\/([\\w-]+)(?:\\/|$)/u)?.[1]`), signal);
      if (!channel) return UNKNOWN;
      const list = `${STUDIO}channel/${channel}/videos/upload`;
      await evaluate(`location.href = ${JSON.stringify(list)}`);
      const onList = () => evaluate(`location.href.split(/[?#]/u)[0] === ${JSON.stringify(list)}`);
      const target = (selector) => listExpression(`return enabled(find(${JSON.stringify(selector)})) ? find(${JSON.stringify(selector)}) : null;`);
      const pageState = resultPage(title);
      if (!await waitFor(drv, async () => await onList() && await evaluate(`Boolean(${filterControl})`), signal)) return UNKNOWN;
      const before = await waitFor(drv, () => evaluate(pageState), signal);
      if (!before || signal.aborted || !await drv.click(tab, filterControl)
        || !await waitFor(drv, () => evaluate(chooseTitleFilter), signal)
        || !await waitFor(drv, () => evaluate(applyTitleFilter(title)), signal)) return UNKNOWN;

      const rows = [];
      const ids = new Set();
      let previous;
      while (!signal.aborted) {
        const page = await waitFor(drv, async () => {
          if (!await onList()) return null;
          const current = await evaluate(pageState);
          if (!current?.filtered) return null;
          if (previous && current.range[0] !== previous.range[1] + 1) return null;
          if (!previous && ![0, 1].includes(current.range[0])) return null;
          // 在仍显示原来有后续页的列表时，不能把筛选标签出现当作结果刷新。
          if (!previous && before.more && JSON.stringify(before.rows) === JSON.stringify(current.rows)
            && JSON.stringify(before.range) === JSON.stringify(current.range)) return null;
          return current;
        }, signal);
        if (!page || signal.aborted || (previous && page.range[2] !== previous.range[2])) return UNKNOWN;
        for (const row of page.rows) {
          if (row.videoId && ids.has(row.videoId)) return UNKNOWN;
          if (row.videoId) ids.add(row.videoId);
          if (row.title === title) rows.push(row);
        }
        if (!page.more) return { status: 'complete', rows };
        previous = page;
        if (!await drv.click(tab, target(NEXT))) return UNKNOWN;
      }
      return UNKNOWN;
    }, { wait: 0 });
  } catch {
    return UNKNOWN;
  }
}
