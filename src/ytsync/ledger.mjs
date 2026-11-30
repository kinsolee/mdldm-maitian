import fs from 'node:fs/promises';
import { readFileSync, renameSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { titleSimilarity } from './text.mjs';

const header = /^(\uFEFF?---[ \t]*(?:\r\n|\n))([\s\S]*?)(^---[ \t]*(?:\r\n|\n|$))/m;
const field = /^([A-Za-z_]\w*):[ \t]*(.*)$/u;
const states = ['已发布', '草稿', '未发布', '不适用'];
const visibilityNames = { UNLISTED: '不公开', PUBLIC: '公开', PRIVATE: '私享' };
export const LEDGER_CONFLICT = '台账写回冲突';

function frontmatter(text) {
  const match = text.match(header);
  return match?.index === 0 ? match : null;
}

function scalar(raw) {
  const s = raw.trim();
  if (!s) return '';
  if (s.startsWith('"')) {
    const quoted = s.match(/^("(?:[^"\\]|\\.)*")[ \t]*(?:#.*)?$/u)?.[1];
    if (quoted) {
      try { return JSON.parse(quoted); } catch { return quoted.slice(1, -1); }
    }
  }
  if (s.startsWith("'")) {
    const quoted = s.match(/^'((?:''|[^'])*)'[ \t]*(?:#.*)?$/u);
    if (quoted) return quoted[1].replace(/''/g, "'");
  }
  return s.replace(/\s+#.*$/, '').trim();
}

function readFields(text) {
  const fm = {};
  let key;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(field);
    if (match) {
      key = match[1];
      const raw = scalar(match[2]);
      fm[key] = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1).split(',').map(scalar).filter(Boolean) : raw;
    } else {
      const item = line.match(/^[ \t]*-[ \t]+(.*)$/);
      if (key && item && (fm[key] === '' || Array.isArray(fm[key]))) fm[key] = [...(fm[key] || []), scalar(item[1])];
    }
  }
  return fm;
}

function materialLinks(body) {
  const links = { mp4: null, srt: null };
  for (const raw of body.matchAll(/https:\/\/s3\.kinso\.in\/[^\s<>"'|)]+/gu)) {
    const url = new URL(raw[0]);
    const type = url.pathname.match(/\.(mp4|srt)$/i)?.[1].toLowerCase();
    if (type && !links[type]) links[type] = url.href;
  }
  return links;
}

export async function scanLedger(dirs, { readFile = fs.readFile, readdir = fs.readdir } = {}) {
  const notes = [];
  const seen = new Set();
  async function walk(dir, root = false) {
    if (seen.has(dir)) return;
    seen.add(dir);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (root && err.code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      const filename = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith('.')) await walk(filename);
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const text = await readFile(filename, 'utf8');
      const match = frontmatter(text);
      if (!match) continue;
      const body = text.slice(match[0].length);
      notes.push({ path: filename, fm: readFields(match[2]), body, links: materialLinks(body) });
    }
  }
  for (const dir of dirs) await walk(path.resolve(dir.replace(/^~(?=\/|$)/, os.homedir())), true);
  return notes;
}

function day(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}(?:$|[ T])/u.test(s) ? Date.parse(s.slice(0, 10)) : NaN;
}

export function matchLedger(notes, { title, postTime }) {
  const postDay = day(postTime);
  let best = null;
  let bestScore = 0.35;
  let tied = false;
  for (const note of notes) {
    if (!(Math.abs(day(note.fm.published) - postDay) <= 86400_000)) continue;
    const platforms = Array.isArray(note.fm.platforms) ? note.fm.platforms : [note.fm.platforms];
    if (!platforms.some((p) => /^B\s*站$/iu.test(p ?? ''))) continue;
    const score = titleSimilarity(title, note.fm.title);
    if (score > bestScore || (score === bestScore && !best)) {
      best = note;
      bestScore = score;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}

export function ledgerYoutubeState(note) {
  const state = note?.fm.youtube;
  return states.includes(state) ? state : null;
}

export async function writeLedgerYoutube(filename, { state, url, visibility }, {
  writeFile = fs.writeFile, readCurrent = readFileSync,
} = {}) {
  if (!states.includes(state)) throw new Error('无效的台账 YouTube 状态');
  const values = { youtube: state, youtube_url: url, youtube_visibility: visibilityNames[visibility] ?? visibility };
  if (Object.values(values).some((v) => v !== undefined && (typeof v !== 'string' || /[\r\n]/.test(v)))) {
    throw new Error('无效的台账 YouTube 字段值');
  }
  const original = statSync(filename, { bigint: true });
  const text = readFileSync(filename, 'utf8');
  const match = frontmatter(text);
  if (!match) throw new Error('台账缺 frontmatter');
  const fm = readFields(match[2]);
  const updated = new Set();
  const eol = match[1].endsWith('\r\n') ? '\r\n' : '\n';
  let fields = match[2].replace(/^(youtube(?:_url|_visibility)?):([ \t]*)([^\r\n]*)/gm, (line, key, spaces, raw) => {
    if (values[key] === undefined) return line;
    if (updated.has(key) || /^[>|]/.test(raw)) throw new Error(`无法安全更新台账 ${key}`);
    updated.add(key);
    const comment = raw.match(/^(?:"(?:[^"\\]|\\.)*"|'(?:''|[^'])*'|[^#]*?)([ \t]+#.*)$/u)?.[1] ?? '';
    return `${key}:${spaces || ' '}${values[key]}${comment}`;
  });
  for (const [key, val] of Object.entries(values)) {
    if (val !== undefined && !updated.has(key)) fields += `${key}: ${val}${eol}`;
  }
  const old = Object.fromEntries(Object.keys(values).map((key) => [key, fm[key] ?? null]));
  const output = match[1] + fields + match[3] + text.slice(match[0].length);
  if (output === text) return old;
  const tmp = path.join(path.dirname(filename), `.${path.basename(filename)}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, output, { encoding: 'utf8', flag: 'wx', mode: Number(original.mode & 0o777n) });
    // 最后一次检查和替换之间不让出 JS 执行权，外部进程仍可能竞争。
    try {
      const currentText = readCurrent(filename, 'utf8');
      const current = statSync(filename, { bigint: true });
      if (currentText !== text || ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some((key) => current[key] !== original[key])) {
        throw new Error(LEDGER_CONFLICT);
      }
      renameSync(tmp, filename);
    } catch (err) {
      if (err.code === 'ENOENT') throw new Error(LEDGER_CONFLICT, { cause: err });
      throw err;
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
  return old;
}
