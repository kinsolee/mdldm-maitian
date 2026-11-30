// 本机 MCP 的解析和非交互凭据读取，沿用影子代理 integrations/vcat 的协议。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function parseToolResultJson(result) {
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const text = (result?.content ?? []).filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text).join('\n').trim();
  return JSON.parse(text);
}

export async function upstreamCredentials(env, readKeychain = execFile) {
  const oldDir = path.join(os.homedir(), 'code/github/kinsolee/mdldm-maitian-vcat-run/integrations/vcat');
  const file = env.VCAT_ENV_FILE || path.join(env.MAITIAN_VCAT_DIR || oldDir, '.env');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  const vars = {};
  if (stat?.isFile() && (stat.mode & 0o777) === 0o600) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (match) vars[match[1]] = match[2];
    }
  }
  const cfg = { ...vars, ...env };
  const url = new URL(cfg.VCAT_UPSTREAM_URL || 'http://127.0.0.1:3199/mcp');
  if (!LOOPBACK.has(url.hostname) || url.protocol !== 'http:' || url.username || url.password || url.search || url.hash) {
    throw new Error('MCP 地址无效');
  }
  let token = cfg.VCAT_UPSTREAM_TOKEN?.trim();
  if (!token && cfg.VCAT_UPSTREAM_TOKEN_KEYCHAIN_SERVICE?.trim()) {
    const account = cfg.VCAT_UPSTREAM_TOKEN_KEYCHAIN_ACCOUNT?.trim() || os.userInfo().username;
    const { stdout } = await readKeychain('/usr/bin/security', [
      'find-generic-password', '-s', cfg.VCAT_UPSTREAM_TOKEN_KEYCHAIN_SERVICE.trim(), '-a', account, '-w',
    ], { encoding: 'utf8', timeout: 15_000 });
    token = stdout.trim();
  }
  if (!token) throw new Error('没有非交互凭据');
  return { url, token };
}
