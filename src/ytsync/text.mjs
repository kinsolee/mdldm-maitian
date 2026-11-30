import { Converter } from 'opencc-js';

const convert = Converter({ from: 'cn', to: 'twp' });
const cut = (s, max) => [...s].slice(0, max).join('');

export const toTw = (s) => convert(String(s ?? ''));
const clean = (s) => toTw(s).replace(/[<>]/g, '').trim();
export const ytTitle = (s) => cut(clean(s).replace(/\s+/gu, ' '), 100);

export function ytDesc(biliDesc, { footer, biliUrl } = {}) {
  const suffix = cut([biliUrl, footer].map(clean).filter(Boolean).join('\n\n'), 5000);
  const room = suffix ? Math.max(0, 4998 - [...suffix].length) : 5000;
  return [cut(clean(biliDesc), room).trimEnd(), suffix].filter(Boolean).join('\n\n');
}

export function ytTags({ biliTags = [], title = '' }, { max = 500 } = {}) {
  const tags = [];
  const seen = new Set();
  let length = 0;
  const words = String(title).split(/[｜|、，,\s]+/u);
  for (const raw of [...biliTags, ...words]) {
    for (const part of clean(raw).split(/[,，]/u)) {
      const tag = part.trim();
      const key = tag.toLowerCase();
      const extra = tag.length + (tags.length ? 1 : 0);
      if (!tag || seen.has(key) || length + extra > max) continue;
      seen.add(key);
      tags.push(tag);
      length += extra;
    }
  }
  return tags;
}

const timecode = '(\\d{2,}:[0-5]\\d:[0-5]\\d,\\d{3})';
const cueTime = new RegExp(`^[ \\t]*${timecode}[ \\t]+-->[ \\t]+${timecode}(?:[ \\t]+.*)?$`);
const millis = (s) => {
  const [h, m, sec, ms] = s.split(/[:,]/).map(Number);
  return ((h * 60 + m) * 60 + sec) * 1000 + ms;
};

export function srtToTw(srtText) {
  const lines = srtText.split(/(\r\n|\n|\r)/);
  let state = 'index';
  let count = 0;
  for (let i = 0; i < lines.length; i += 2) {
    const line = i === 0 ? lines[i].replace(/^\uFEFF/, '') : lines[i];
    if (state === 'index' && /^[ \t]*\d+[ \t]*$/.test(line)) {
      state = 'time';
    } else if (state === 'time') {
      const match = line.match(cueTime);
      if (!match || millis(match[1]) >= millis(match[2])) throw new Error('无效的 SRT 时间轴');
      state = 'text';
    } else if ((state === 'text' || state === 'body') && line.trim()) {
      if (state === 'text') count++;
      lines[i] = toTw(lines[i]);
      state = 'body';
    } else if ((state === 'body' || state === 'index') && !line.trim()) {
      state = 'index';
    } else {
      throw new Error('无效的 SRT 字幕块');
    }
  }
  if (!count || state === 'time' || state === 'text') throw new Error('SRT 缺少完整字幕块');
  return lines.join('');
}

function titleChars(s) {
  return [...toTw(s).normalize('NFKC').toLowerCase().split('|')[0]
    .replace(/^\s*(?:口播影片|口播|影片)\s*[:：]\s*/u, '').replace(/[^\p{L}\p{N}]/gu, '')];
}

export function titleSimilarity(a, b) {
  const left = titleChars(a);
  const right = titleChars(b);
  if (!left.length || !right.length) return 0;
  if (left.join('') === right.join('')) return 1;
  if (left.length < 2 || right.length < 2) return 0;
  const pairs = new Map();
  for (let i = 1; i < left.length; i++) {
    const pair = left[i - 1] + left[i];
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 1; i < right.length; i++) {
    const pair = right[i - 1] + right[i];
    const count = pairs.get(pair) ?? 0;
    if (count > 0) {
      overlap++;
      pairs.set(pair, count - 1);
    }
  }
  return 2 * overlap / (left.length + right.length - 2);
}
