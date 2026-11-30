import path from 'node:path';

export const DEFAULTS = Object.freeze({
  upload: false,
  visibility: 'UNLISTED',
  madeForKids: false,
  minSeconds: 180,
  maxPerRun: 1,
  biliUid: '478358005',
  ledgerDirs: Object.freeze(['~/Documents/OPC-vault/10.个人IP/创作/成品', '~/Documents/OPC-vault/10.个人IP/创作/草稿']),
  captionLanguage: '中文（台湾）',
  videoLanguage: '中文',
  descFooter: '',
  packDirPattern: '{date}-{bvid}-youtube',
});

export function loadYtSyncConfig(config = {}) {
  const input = config.youtubeSync;
  if (input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input))) throw new Error('youtubeSync 必须是对象');
  const cfg = { ...DEFAULTS, ...input };
  const check = (key, valid) => { if (!valid) throw new Error(`youtubeSync.${key} 无效`); };
  check('upload', typeof cfg.upload === 'boolean');
  check('visibility', ['UNLISTED', 'PUBLIC', 'PRIVATE'].includes(cfg.visibility));
  check('madeForKids', cfg.madeForKids === false);
  for (const key of ['minSeconds', 'maxPerRun']) check(key, Number.isSafeInteger(cfg[key]) && cfg[key] > 0);
  const day = Date.parse(cfg.since);
  check('since', cfg.since === undefined || typeof cfg.since === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(cfg.since)
    && Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === cfg.since);
  check('biliUid', typeof cfg.biliUid === 'string' && /^\d+$/.test(cfg.biliUid));
  const nonempty = (s) => typeof s === 'string' && !!s.trim();
  check('ledgerDirs', Array.isArray(cfg.ledgerDirs) && cfg.ledgerDirs.every(nonempty));
  for (const key of ['captionLanguage', 'videoLanguage']) check(key, nonempty(cfg[key]));
  check('descFooter', typeof cfg.descFooter === 'string');
  const pattern = cfg.packDirPattern;
  check('packDirPattern', nonempty(pattern) && pattern.includes('{bvid}') && path.basename(pattern) === pattern
    && !/[\\:\u0000-\u001f]/u.test(pattern) && !/[{}]/.test(pattern.replace(/\{(?:bvid|date)\}/g, '')));
  return Object.freeze({ ...cfg, ledgerDirs: Object.freeze([...cfg.ledgerDirs]) });
}

export function requirePackSince(cfg) {
  if (!cfg.since) throw new Error('请先配置 youtubeSync.since（YYYY-MM-DD），再打包');
}
