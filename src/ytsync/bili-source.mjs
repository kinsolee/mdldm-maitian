import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const exec = promisify(execFile);
const api = 'https://api.bilibili.com';
const biliOrigin = 'https://www.bilibili.com';
const ytdlp = ['--ignore-config', '--no-cookies', '--no-cookies-from-browser', '--no-playlist'];
const execOptions = { timeout: 600_000, maxBuffer: 2 * 1024 * 1024 };
const tagNames = (items) => Array.isArray(items)
  ? items.map((tag) => typeof tag === 'string' ? tag : tag?.tag_name).filter((name) => typeof name === 'string' && name.trim())
  : [];
export const isBvid = (s) => typeof s === 'string' && /^BV[0-9A-Za-z]{10}$/.test(s);
export const biliUrl = (bvid) => {
  if (!isBvid(bvid)) throw new Error('无效的 B 站 BV 号');
  return `${biliOrigin}/video/${bvid}/`;
};

async function faststart(file) {
  const handle = await fs.open(file, 'r');
  try {
    const { size: end } = await handle.stat();
    const header = Buffer.alloc(16);
    let foundMoov = false;
    for (let pos = 0; pos + 8 <= end;) {
      const { bytesRead } = await handle.read(header, 0, header.length, pos);
      if (bytesRead < 8) return false;
      const type = header.toString('latin1', 4, 8);
      let size = header.readUInt32BE(0);
      if (size === 1 && bytesRead < 16) return false;
      if (size === 1) size = Number(header.readBigUInt64BE(8));
      if (size === 0) size = end - pos;
      if (size < 8 || pos + size > end) return false;
      if (type === 'mdat') return foundMoov;
      if (type === 'moov') foundMoov = true;
      pos += size;
    }
    return false;
  } finally {
    await handle.close();
  }
}

export function makeBiliSource({ fetchImpl = fetch, execFileImpl = exec, tmpDir = os.tmpdir() } = {}) {
  const run = (program, args) => execFileImpl(program, args, execOptions);
  async function scratch(runInDir) {
    const dir = await fs.mkdtemp(path.join(tmpDir, 'ytsync-'));
    try { return await runInDir(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
  }

  async function request(endpoint, bvid) {
    biliUrl(bvid);
    const response = await fetchImpl(`${api}${endpoint}?${new URLSearchParams({ bvid })}`, {
      credentials: 'omit',
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: biliOrigin + '/' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`B 站公开接口 HTTP ${response.status}`);
    const json = await response.json();
    if (json.code !== 0 || json.data == null) throw new Error(`B 站公开接口错误 ${json.code}`);
    return json.data;
  }

  const remux = (from, to) => run('ffmpeg', ['-nostdin', '-v', 'error', '-n', '-i', from,
    '-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart', to]);

  async function probe(file) {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'format=duration:stream=width,height:stream_side_data=rotation:stream_tags=rotate', '-of', 'json', file]);
    const data = JSON.parse(stdout);
    const video = data.streams?.[0];
    const durationSec = Number(data.format?.duration);
    if (!video || !Number.isFinite(durationSec) || durationSec <= 0 || !(video.width > 0 && video.height > 0)) {
      throw new Error('成片缺时长或视频流');
    }
    const angle = Number(video.side_data_list?.find((item) => item.rotation != null)?.rotation ?? video.tags?.rotate ?? 0);
    const rotated = Math.abs(angle % 180) === 90;
    return { durationSec, width: rotated ? video.height : video.width, height: rotated ? video.width : video.height, faststart: await faststart(file) };
  }

  return {
    async view(bvid) {
      const { duration, cid, pic, dimension, title, desc, pubdate, tag, tags, owner, state } = await request('/x/web-interface/view', bvid);
      if (!Number.isSafeInteger(duration) || duration <= 0 || !Number.isFinite(pubdate) || !title) throw new Error('B 站作品详情缺时长、标题或日期');
      const cover = typeof pic === 'string' ? pic.replace(/^http:\/\//i, 'https://').replace(/^\/\//, 'https://') : pic;
      return { durationSec: duration, cid, pic: cover, dimension, title, desc, pubdate,
        uid: String(owner?.mid ?? ''), published: state === 0, tags: [...tagNames(tags), ...tagNames(tag)] };
    },
    async tags(bvid) {
      return tagNames(await request('/x/tag/archive/tags', bvid));
    },
    async downloadVideo(bvid, outFile) {
      await scratch(async (dir) => {
        const raw = path.join(dir, 'video.mp4');
        await run('yt-dlp', [...ytdlp, '-f', 'bv*[vcodec^=avc1]+ba/b', '--merge-output-format', 'mp4', '-o', raw, '--', biliUrl(bvid)]);
        await remux(raw, outFile);
      });
      const { durationSec, width, height } = await probe(outFile);
      return { file: outFile, width, height, durationSec };
    },
    async downloadUrl(url, outFile) {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('素材必须使用公开 HTTPS 链接');
      const download = (file) => run('curl', ['--disable', '--fail', '--location', '--silent', '--show-error',
        '--proto', '=https', '--proto-redir', '=https', '--max-time', '480', '--output', file, '--', parsed.href]);
      if (path.extname(outFile) === '.mp4') {
        await scratch(async (dir) => {
          const raw = path.join(dir, 'source.mp4');
          await download(raw);
          if (await faststart(raw)) await fs.copyFile(raw, outFile);
          else await remux(raw, outFile);
        });
      } else {
        await download(outFile);
      }
      return outFile;
    },
    async tryAiSubtitle(bvid, outFile) {
      const url = biliUrl(bvid);
      return scratch(async (dir) => {
        await run('yt-dlp', [...ytdlp, '--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', 'zh.*',
          '--sub-format', 'srt/best', '--convert-subs', 'srt', '-o', path.join(dir, 'caption.%(ext)s'), '--', url]);
        const file = (await fs.readdir(dir)).sort().find((name) => name.endsWith('.srt'));
        if (!file) return null;
        await fs.copyFile(path.join(dir, file), outFile);
        return outFile;
      });
    },
    async makeThumb(srcImg, outJpg) {
      for (const quality of ['2', '6', '12']) {
        await run('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', srcImg, '-frames:v', '1', '-vf',
          'scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1',
          '-q:v', quality, outJpg]);
        if ((await fs.stat(outJpg)).size <= 2_000_000) return outJpg;
      }
      throw new Error('封面超过 2 MB');
    },
    probe,
  };
}
