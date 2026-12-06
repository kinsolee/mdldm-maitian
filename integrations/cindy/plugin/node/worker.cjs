'use strict';
// 麦田插件的随包 Node 工作进程。只读、只转发：不写任何文件，不起别的进程，不联网（只连本机回环）。
//
// 做三件事：
// 1. 读麦田检出的 config.json，拿到网页端口（web.port，缺省 8787）和访问口令（web.key，可以没有）。
// 2. 在 127.0.0.1 的随机端口上开一个只给本插件页面用的转发口：请求原样转给麦田网页，由这里带上口令 cookie。
//    插件页面把转发口装进 <iframe>。口令只加在转发口里，不交给页面（页面和电子脑都拿不到口令）。
//    为什么不让页面直接开 127.0.0.1:8787：麦田的登录 cookie 是 SameSite=Lax，而插件页面的顶层源是
//    cindy-ghost://，对 127.0.0.1 来说是跨站；这种 cookie 在跨站子帧里既设不上也带不上，打开就是 401。
// 3. 探活麦田网页，并取「Cindy 接入」页的链路状态（接收端、收件箱、MCP、对照文件），给页面工具条用。
//
// 协议：一行一个 JSON-RPC 2.0 对象。stdout 只写协议消息，日志写 stderr，日志里不写口令。
// 预料之中的情况（找不到配置、网页没在跑、口令不对）用 result 里的 ok:false 返回，不用 JSON-RPC error。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const readline = require('node:readline');

const DEFAULT_DIR = path.join(os.homedir(), 'code', 'github', 'kinsolee', 'mdldm-maitian');
const PROBE_PATH = '/manifest.webmanifest'; // 不用口令就能取；200 就是网页在跑
const LINK_PATH = '/api/cindy/status'; // 要口令；顺带拿到整条链路的状态
const PROBE_TIMEOUT_MS = 4000;
const LINK_TIMEOUT_MS = 12000; // 麦田这边会去探 MCP 和接收端，各自最多 5 秒
const UPSTREAM_IDLE_MS = 120000; // 转发的空闲超时：下载、长连接只要有数据在流就不会触发
const MAX_BODY_BYTES = 2 * 1024 * 1024;
// 口令要放进 cookie，只能是 RFC 6265 的 cookie 八位组；不是的话直接报配置错，免得带出去时把进程带崩。
const COOKIE_OCTETS = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;
// 转发时逐跳去掉的头。transfer-encoding 由 Node 按需再加，连过去会重复。
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
// 麦田的 localOnly() 见到这些头就不再把请求当成来自本机（它据此保护换 token 这类操作），所以一个都不带过去。
const PROXY_HINT = /^(x-forwarded-|x-real-ip$|forwarded$|via$|cf-|cdn-loop$|true-client-ip$|x-original-)/;

const state = { dir: null, port: 8787, key: '', name: '麦田', server: null };

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function fail(code, message, extra) {
  return Object.assign({ ok: false, code, message }, extra || {});
}

const number = (v) => (Number.isFinite(v) ? v : null);

// ---------- 1. 读配置 ----------

// 每次请求都重读：用户改了端口或口令，不用重启插件。
function configure(params) {
  const asked = typeof params.checkoutDir === 'string' ? params.checkoutDir.trim() : '';
  const dir = path.resolve(asked || process.env.MAITIAN_HOME || DEFAULT_DIR);
  const file = path.join(dir, 'config.json');
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fail('CONFIG_NOT_FOUND', `找不到 ${file}`, { file, checkoutDir: dir });
    if (e instanceof SyntaxError) return fail('CONFIG_INVALID', `${file} 不是合法的 JSON`, { file, checkoutDir: dir });
    return fail('CONFIG_UNREADABLE', `读不了 ${file}`, { file, checkoutDir: dir });
  }
  const web = (cfg && typeof cfg === 'object' && cfg.web) || {};
  const port = Number(web.port);
  const key = typeof web.key === 'string' ? web.key : '';
  if (key && !COOKIE_OCTETS.test(key)) return fail('CONFIG_INVALID', `${file} 的 web.key 里有不能放进 cookie 的字符`, { file, checkoutDir: dir });
  state.dir = dir;
  state.port = Number.isInteger(port) && port > 0 && port < 65536 ? port : 8787;
  state.key = key;
  state.name = typeof cfg.name === 'string' && cfg.name.trim() ? cfg.name.trim() : '麦田';
  return { ok: true };
}

const base = () => `http://127.0.0.1:${state.port}`;

// ---------- 3. 探活与链路状态 ----------

function getJSON(pathname, timeoutMs, withKey) {
  return new Promise((resolve, reject) => {
    const headers = withKey && state.key ? { Cookie: `mt_key=${state.key}` } : {};
    const req = http.request({ host: '127.0.0.1', port: state.port, path: pathname, method: 'GET', headers, agent: false }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 不是 JSON 就当没有 */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end();
  });
}

function serverDown(e) {
  const why = e.code === 'ETIMEDOUT' ? '连接超时' : e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET' ? '连接被拒绝' : `连接失败（${e.code || 'error'}）`;
  return fail('SERVER_DOWN', `${base()} 没有响应：${why}`, { port: state.port, checkoutDir: state.dir });
}

async function status(params) {
  const cfg = configure(params);
  if (!cfg.ok) return cfg;
  let probed;
  try {
    probed = await getJSON(PROBE_PATH, PROBE_TIMEOUT_MS, false);
  } catch (e) {
    return serverDown(e);
  }
  if (probed.status !== 200) return fail('SERVER_UNEXPECTED', `${base()} 有服务，但不像麦田网页（/manifest.webmanifest 回 ${probed.status}）`, { port: state.port, checkoutDir: state.dir });
  const proxyPort = await ensureProxy();
  return { ok: true, up: true, url: `http://127.0.0.1:${proxyPort}/`, port: state.port, name: state.name, checkoutDir: state.dir, hasKey: Boolean(state.key) };
}

async function link(params) {
  const cfg = configure(params);
  if (!cfg.ok) return cfg;
  let res;
  try {
    res = await getJSON(LINK_PATH, LINK_TIMEOUT_MS, true);
  } catch (e) {
    return serverDown(e);
  }
  if (res.status === 401) return fail('KEY_REJECTED', '麦田网页不认 config.json 里的 web.key：在麦田里核对后重试', { port: state.port, checkoutDir: state.dir });
  if (res.status !== 200 || !res.json || typeof res.json !== 'object') return fail('SERVER_UNEXPECTED', `读不到链路状态（/api/cindy/status 回 ${res.status}）`, { port: state.port, checkoutDir: state.dir });
  const j = res.json;
  // 只挑开关和数字，别的字段（路径、错误原文）不带出去
  const receiver = j.receiver && j.receiver.ok === true ? { ok: true, total: number(j.receiver.total), processed: number(j.receiver.processed), pending: number(j.receiver.pending) } : { ok: false };
  const inbox = j.inbox && typeof j.inbox === 'object' ? { pending: number(j.inbox.pending), processed: number(j.inbox.processed) } : null;
  return { ok: true, receiver, inbox, mcp: { ok: Boolean(j.mcp && j.mcp.ok) }, ledger: { exists: Boolean(j.ledger && j.ledger.exists), rows: number(j.ledger && j.ledger.rows) } };
}

// 带口令的登录地址。只有电子脑为「在侧栏浏览器打开」取它，直接交给宿主的侧栏浏览器，不回给页面。
function loginUrl(params) {
  const cfg = configure(params);
  if (!cfg.ok) return cfg;
  return { ok: true, url: state.key ? `${base()}?key=${encodeURIComponent(state.key)}` : `${base()}` };
}

// ---------- 2. 转发口 ----------

async function ensureProxy() {
  if (state.server && state.server.listening) return state.server.address().port;
  const server = http.createServer(forward);
  // 麦田网页不用 WebSocket，也不需要 CONNECT：这两种一律断开，转发口只做普通 HTTP。
  server.on('upgrade', (req, socket) => socket.destroy());
  server.on('connect', (req, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    const onError = (e) => { if (state.server === server) state.server = null; reject(e); };
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      console.error(`[maitian-worker] 转发口已开 127.0.0.1:${server.address().port} -> ${base()}`);
      resolve();
    });
  });
  state.server = server;
  return server.address().port;
}

function forward(req, res) {
  // 浏览器对普通 http 发的是 origin-form；万一收到绝对形式，取出路径部分再转。
  let target = req.url;
  if (/^https?:\/\//i.test(target)) {
    try { const u = new URL(target); target = u.pathname + u.search; } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('bad request');
      return;
    }
  }
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const h = name.toLowerCase();
    if (h === 'host' || h === 'cookie' || HOP_HEADERS.has(h) || PROXY_HINT.test(h)) continue;
    headers[h] = value;
  }
  headers.host = `127.0.0.1:${state.port}`;
  // 麦田用「Origin 等于本机地址」判断是不是页面自己发的请求；页面发来的是转发口的端口，换回麦田自己的。
  if (typeof headers.origin === 'string') headers.origin = headers.origin.replace(/^(http:\/\/127\.0\.0\.1):\d+/i, `$1:${state.port}`);
  if (typeof headers.referer === 'string') headers.referer = headers.referer.replace(/^(http:\/\/127\.0\.0\.1):\d+/i, `$1:${state.port}`);
  // 页面带来的 cookie 一律不转，登录全靠这里的口令；麦田回的 Set-Cookie 也不交还，页面里不留副本。
  if (state.key) headers.cookie = `mt_key=${state.key}`;

  const up = http.request({ host: '127.0.0.1', port: state.port, method: req.method, path: target, headers }, (ur) => {
    const out = {};
    for (const [name, value] of Object.entries(ur.headers)) {
      const h = name.toLowerCase();
      if (h === 'set-cookie' || HOP_HEADERS.has(h)) continue;
      out[name] = value;
    }
    res.writeHead(ur.statusCode, out);
    ur.pipe(res);
  });
  up.setTimeout(UPSTREAM_IDLE_MS, () => up.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
  up.on('error', (e) => {
    if (res.headersSent) return res.destroy();
    const why = e.code === 'ETIMEDOUT' ? '麦田网页响应超时' : e.code === 'ECONNREFUSED' ? '麦田网页没有在跑' : `麦田网页连接失败（${e.code || 'error'}）`;
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`${why}。回到插件工具条点「刷新」重试。`);
  });
  req.pipe(up);
}

// ---------- JSON-RPC ----------

const METHODS = { 'maitian/status': status, 'maitian/link': link, 'maitian/loginUrl': loginUrl };

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    reply({ jsonrpc: '2.0', id: request && request.id !== undefined ? request.id : null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const method = request.method;
  if (!Object.prototype.hasOwnProperty.call(METHODS, method)) {
    reply({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  try {
    reply({ jsonrpc: '2.0', id: request.id, result: await METHODS[method](request.params || {}) });
  } catch (e) {
    // 只记错误码，不记 message：底层错误文案可能带着请求细节
    console.error(`[maitian-worker] ${method} 出错：${(e && e.code) || 'error'}`);
    reply({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'MAITIAN_FAILED: 麦田插件后台出错，请重试；还不行就重新打开这个页面' } });
  }
});
