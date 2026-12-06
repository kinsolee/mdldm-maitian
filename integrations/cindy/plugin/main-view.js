// 麦田主视图：一条工具条 + 一个装着麦田网页的 iframe。
// 数据都经 BroadcastChannel 交给电子脑（main.js）；页面自己不连麦田，也拿不到口令。
const $ = (id) => document.getElementById(id);
const frame = $('frame');
const STATUS_OK_MS = 60000; // 麦田在跑：每分钟探一次，顺带让随包进程保持活着（它空闲久了会被回收，回收后转发口就没了）
const STATUS_DOWN_MS = 10000; // 麦田没在跑：每 10 秒探一次，起来就自动打开
const LINK_MS = 5 * 60000;
const CALL_TIMEOUT_MS = 60000;

const S = { dir: undefined, status: null, link: null, linkError: '', notice: '', url: '', timers: { status: 0, link: 0 } };
const toast = (() => {
  const el = $('toast');
  let timer = 0;
  return (text) => {
    el.textContent = text;
    el.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(() => { el.hidden = true; }, 4000);
  };
})();

// ---------- 与电子脑通信：先叫醒，再广播，按 reqId 重发直到收到回执（电子脑按 reqId 去重） ----------
const channel = new BroadcastChannel('maitian');
const pending = new Map();
channel.onmessage = ({ data }) => {
  const p = data?.type === 'res' && pending.get(data.reqId);
  if (!p) return;
  pending.delete(data.reqId);
  clearInterval(p.timer);
  if (data.ok) p.resolve(data.data);
  else p.reject(Object.assign(new Error(data.message || data.code), { code: data.code, data: data.data }));
};
function call(op, args) {
  return fetch('/wake').catch(() => {}).then(() => new Promise((resolve, reject) => {
    const reqId = `${op}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const post = () => channel.postMessage({ type: 'req', reqId, op, args });
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > CALL_TIMEOUT_MS) {
        clearInterval(timer);
        pending.delete(reqId);
        reject(Object.assign(new Error('电子脑没有回应'), { code: 'TIMEOUT' }));
      } else post();
    }, 600);
    pending.set(reqId, { resolve, reject, timer });
    post();
  }));
}

// ---------- 偏好：麦田检出目录（存在宿主代管的 /kv 里，卸载插件时清除） ----------
async function readKv() {
  try { return await (await fetch('/kv')).json(); } catch { return {}; }
}
async function saveDir(dir) {
  const kv = await readKv();
  const r = await fetch('/kv', { method: 'PUT', body: JSON.stringify({ ...kv, checkoutDir: dir }) });
  if (!r.ok) throw new Error(`/kv 回 ${r.status}`);
}

// ---------- 画面 ----------
function setStatus(tone, text, title) {
  $('dot').className = `dot ${tone}`;
  $('status-text').textContent = text;
  $('status').title = title || '';
}
function showNotice(kind, title, detail, { retry = false, settings = false } = {}) {
  S.notice = kind;
  $('notice-title').textContent = title;
  $('notice-detail').textContent = detail || '';
  $('notice-retry').hidden = !retry;
  $('notice-settings').hidden = !settings;
  $('notice').hidden = false;
}
// 传了 kind 就只收起同一种提示：麦田没在跑的提示不该被「链路状态读到了」顺手收掉
function hideNotice(kind) {
  if (kind && S.notice !== kind) return;
  S.notice = '';
  $('notice').hidden = true;
}

function setFrameVisible(visible) {
  frame.hidden = !visible;
  $('empty').hidden = visible;
}
function openFrame() {
  hideNotice();
  $('loading').hidden = false;
  setFrameVisible(true);
  frame.src = S.url;
}
frame.addEventListener('load', () => { $('loading').hidden = true; });

function reloadFrame() {
  if (frame.hidden || !S.url) return;
  try { frame.contentWindow.location.reload(); } catch { openFrame(); }
}

function renderLink() {
  const box = $('link');
  box.replaceChildren();
  const add = (text, tone, title, optional) => {
    const chip = document.createElement('span');
    chip.className = `chip${tone ? ` ${tone}` : ''}${optional ? ' opt' : ''}`;
    chip.textContent = text;
    chip.title = title;
    box.append(chip);
  };
  const link = S.link;
  if (!link) {
    if (S.linkError) add('链路状态读取失败', 'bad', S.linkError);
    return;
  }
  add(link.receiver.ok ? '接收端 ✓' : '接收端 ✕', link.receiver.ok ? 'ok' : 'bad', link.receiver.ok ? '麦田的事件接收端在跑' : '麦田的事件接收端没在跑');
  const n = link.inbox && Number.isFinite(link.inbox.pending) ? link.inbox.pending : null;
  if (link.inbox) add(n == null ? '收件箱' : n > 0 ? `待处理 ${n}` : '无待处理', n > 0 ? 'warn' : '', `收件箱：待处理 ${n ?? '?'} 条，已处理 ${link.inbox.processed ?? '?'} 条`);
  add(link.mcp.ok ? 'MCP ✓' : 'MCP ✕', link.mcp.ok ? 'ok' : 'bad', link.mcp.ok ? '麦田 MCP（给 Cindy 挂的只读工具）在跑' : '麦田 MCP 没连上');
  if (link.ledger.exists) add(`对照 ${link.ledger.rows ?? 0} 行`, '', 'Cindy 定时任务「麦田事件对照」已写出的对照文件', true);
}

// ---------- 状态轮询 ----------
function schedule(name, ms) {
  clearTimeout(S.timers[name]);
  S.timers[name] = setTimeout(() => (name === 'status' ? refreshStatus() : refreshLink()), ms);
}

const TRANSIENT = new Set(['SERVER_DOWN', 'TIMEOUT', 'NODE_FAILED', 'MAITIAN_FAILED', 'FAILED']);

async function refreshStatus() {
  let st;
  try {
    st = await call('status', { checkoutDir: S.dir });
  } catch (err) {
    S.status = null;
    S.link = null; // 麦田都没连上，上一轮的链路状态已经不作数，别留在工具条上误导
    S.linkError = '';
    renderLink();
    setFrameVisible(false);
    const transient = TRANSIENT.has(err.code);
    if (err.code === 'SERVER_DOWN') {
      setStatus('bad', '麦田网页没在跑', err.message);
      showNotice('down', '麦田网页没有在跑', `${err.message}。确认麦田守护进程已启动（launchctl list 里能看到 com.maitian.daemon），起来后会自动打开。`, { retry: true });
    } else if (err.code && err.code.startsWith('CONFIG_')) {
      setStatus('bad', '找不到麦田的配置', err.message);
      showNotice('config', '插件读不到麦田的配置', `${err.message}。在设置里填麦田的检出目录。`, { settings: true });
    } else if (err.code === 'SERVER_UNEXPECTED') {
      setStatus('bad', '端口上不是麦田', err.message);
      showNotice('config', '配置的端口上不是麦田网页', `${err.message}。在设置里核对麦田的检出目录。`, { settings: true });
    } else {
      setStatus('wait', '连接中断', err.message);
      showNotice('transient', '插件后台没有回应', `${err.message || '请重试'}。`, { retry: true });
    }
    if (transient) schedule('status', STATUS_DOWN_MS);
    return;
  }
  S.status = st;
  const target = `127.0.0.1:${st.port}`;
  setStatus('ok', `已连接 · ${target}`, `麦田网页 ${target}；检出 ${st.checkoutDir}`);
  if (S.url !== st.url) {
    S.url = st.url;
    openFrame();
  }
  if (!S.link || S.linkError) await refreshLink();
  schedule('status', STATUS_OK_MS);
}

async function refreshLink() {
  try {
    const link = await call('link', { checkoutDir: S.dir });
    // 等结果的这段时间里麦田掉线了：这份结果丢弃，下一轮连上再读
    if (!S.status) return schedule('link', LINK_MS);
    S.link = link;
    S.linkError = '';
    hideNotice('key');
  } catch (err) {
    if (!S.status) return schedule('link', LINK_MS);
    S.link = null;
    if (err.code === 'KEY_REJECTED') {
      S.linkError = 'config.json 里的 web.key 和麦田网页的访问口令对不上';
      showNotice('key', '访问口令对不上', 'config.json 里的 web.key 和麦田网页正在用的口令不一致，页面里会是「需要访问口令」。核对后点「刷新」。', { retry: true });
    } else {
      S.linkError = `读不到链路状态（${err.code || '出错'}）`;
    }
  }
  renderLink();
  schedule('link', LINK_MS);
}

// ---------- 按钮 ----------
$('reload').addEventListener('click', () => {
  S.linkError = '';
  refreshStatus();
  refreshLink();
  if (S.url) reloadFrame();
});
$('notice-retry').addEventListener('click', () => {
  S.linkError = '';
  refreshStatus();
});
$('notice-settings').addEventListener('click', openSettings);
$('gear').addEventListener('click', openSettings);

const SIDEBAR_ERRORS = {
  RATE_LIMITED: '刚打开过，等几秒再点',
  URL_NOT_ALLOWED: '这个地址不在插件允许打开的范围里',
  PREVIEW_UNSUPPORTED: '这版 Cindy 不支持在侧栏浏览器里打开网页',
};
$('open').addEventListener('click', async () => {
  const button = $('open');
  button.disabled = true;
  try {
    const result = await call('openInSidebar', { checkoutDir: S.dir });
    if (!result || result.ok === false) toast(SIDEBAR_ERRORS[result && result.errorCode] || (result && result.message) || '没能在侧栏浏览器里打开');
  } catch (err) {
    toast(err.message || SIDEBAR_ERRORS[err.code] || '没能在侧栏浏览器里打开');
  } finally {
    button.disabled = false;
  }
});

function openSettings() {
  const fallback = (S.status && S.status.checkoutDir) || '';
  $('dir').value = S.dir || '';
  $('dir-default').textContent = fallback ? `留空用默认位置：${fallback}` : '';
  $('settings').showModal();
}
$('save').addEventListener('click', async () => {
  const value = $('dir').value.trim();
  try {
    await saveDir(value);
  } catch {
    toast('设置没保存上，再试一次');
    return;
  }
  S.dir = value || undefined;
  S.url = ''; // 换了目录，端口和口令可能都变了：重新解析并重开页面
  S.link = null;
  S.linkError = '';
  $('settings').close();
  await refreshStatus();
});

async function init() {
  const kv = await readKv();
  S.dir = typeof kv.checkoutDir === 'string' && kv.checkoutDir.trim() ? kv.checkoutDir.trim() : undefined;
  await refreshStatus();
}

init().catch((err) => {
  setStatus('bad', '出错了', err.message);
  setFrameVisible(false);
  showNotice('transient', '麦田插件出错了', `${err.message || '请重新打开这个页面'}`, { retry: true });
});
