// 麦田插件电子脑：主视图经 BroadcastChannel 发请求，这里转给随包 Node 进程或宿主。
// 页面只拿得到转发口地址和链路状态。麦田网页的口令只存在于 Node 进程里；
// 这边只在「在侧栏浏览器打开」时经手一次带口令的登录地址，直接交给宿主，不回给页面。
const channel = new BroadcastChannel('maitian');
const results = new Map(); // reqId → 已完成的回执；页面重发同一 reqId 时直接复用，不重复执行
const inFlight = new Set();

function codeError(code, message) {
  return Object.assign(new Error(message || code), { code });
}

// 随包 Node 把错误码放在 message 开头：「CODE」或「CODE: 详情」。
async function node(method, params, timeoutMs = 20000) {
  const response = await cindy.node.request({ method, params, timeoutMs });
  if (!response.ok) {
    const [, code, detail] = /^([A-Z_]+)(?::\s*([\s\S]*))?$/.exec(response.message || '') || [];
    throw codeError(code || 'NODE_FAILED', detail || response.message);
  }
  // 预料之中的情况（找不到配置、网页没在跑）Node 用 ok:false 回，这里统一转成带 code 的错误；原始结果随 data 带给页面
  const result = response.result;
  if (result && result.ok === false) throw Object.assign(codeError(result.code || 'MAITIAN_FAILED', result.message), { data: result });
  return result;
}

const OPS = {
  status: (args) => node('maitian/status', args),
  // 麦田那边会顺手去探 MCP 和接收端，慢的时候要十几秒
  link: (args) => node('maitian/link', args, 30000),
  // 结果直接透传给页面：{ ok } 或 { ok:false, errorCode, message }
  async openInSidebar(args) {
    if (typeof cindy.preview !== 'function') throw codeError('PREVIEW_UNSUPPORTED', '这版 Cindy 不支持在侧栏浏览器里打开网页');
    const { url } = await node('maitian/loginUrl', args);
    return cindy.preview({ url });
  },
};

channel.onmessage = async ({ data }) => {
  if (data?.type !== 'req' || !Object.prototype.hasOwnProperty.call(OPS, data.op)) return;
  const { reqId } = data;
  if (results.has(reqId)) return channel.postMessage(results.get(reqId));
  if (inFlight.has(reqId)) return;
  inFlight.add(reqId);
  let res;
  try {
    res = { type: 'res', reqId, ok: true, data: await OPS[data.op](data.args || {}) };
  } catch (err) {
    // 跨 contextBridge 抛出的错误会丢掉 code 属性，宿主把错误码同时放在 message 里。
    res = { type: 'res', reqId, ok: false, code: err.code || (/^[A-Z_]+$/.test(err.message) ? err.message : 'FAILED'), message: err.message, data: err.data };
  }
  inFlight.delete(reqId);
  results.set(reqId, res);
  if (results.size > 200) results.delete(results.keys().next().value);
  channel.postMessage(res);
};
