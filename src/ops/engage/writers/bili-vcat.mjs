// 小 V猫只负责定位和触发发送。是否送达由 B 站页面回读确认。
import { isDeepStrictEqual } from 'node:util';
import { parseToolResultJson, upstreamCredentials } from '../../vcat-upstream.mjs';

const REPLY = 'vcat_reply_comment';
const DM = 'vcat_send_message';
const COMMENTS = 'vcat_list_comments';
const MESSAGES = 'vcat_get_session_messages';
export const BILI_VCAT_TOOLS = Object.freeze({
  [COMMENTS]: Object.freeze(['uids', 'keyword', 'startDate', 'endDate', 'includeAuthor', 'page', 'pageSize']),
  [MESSAGES]: Object.freeze(['sessionId', 'uid', 'limit', 'refresh']),
  [REPLY]: Object.freeze(['uid', 'commentId', 'content']),
  [DM]: Object.freeze(['sessionId', 'uid', 'text']),
});
const TIMEOUT_MS = 20_000;
const COMMENT_PAGES = 3;
export const VCAT_BUDGET_MS = (2 * COMMENT_PAGES + 1) * TIMEOUT_MS;
export const biliVcatEnabled = () => !['off', '0', 'false'].includes(process.env.MAITIAN_BILI_VCAT?.trim().toLowerCase());

async function openUpstream(signal) {
  const [{ Client }, { StreamableHTTPClientTransport }, { url, token }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    upstreamCredentials(process.env),
  ]);
  signal.throwIfAborted();
  const client = new Client({ name: 'maitian-bili-vcat', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` }, signal, redirect: 'error' },
  });
  try {
    await client.connect(transport, {});
    return client;
  } catch (error) {
    void close(client);
    throw error;
  }
}

async function close(client) {
  try { await client?.close(); } catch { /* 清理失败不影响写入判定 */ }
}

function connectionNote(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.code);
  const http = [401, 403].includes(status) ? status : /\b(?:401|403)\b/.exec(error?.message ?? '')?.[0];
  return http ? `小 V猫鉴权失败（HTTP ${http}）` : '小 V猫客户端或连接不可用';
}

async function writeSchema(client, name, signal) {
  let cursor;
  const seen = new Set();
  do {
    signal.throwIfAborted();
    const { tools, nextCursor } = await client.listTools(cursor === undefined ? undefined : { cursor }, { signal });
    const tool = tools?.find((item) => item.name === name);
    if (tool) return tool.inputSchema;
    cursor = nextCursor;
    if (cursor == null || typeof cursor !== 'string' || seen.has(cursor)) break;
    seen.add(cursor);
  } while (seen.size < 200);
  throw new Error('小 V猫缺少写工具');
}

function validateWrite(name, args, schema) {
  const keys = BILI_VCAT_TOOLS[name];
  // 私信 schema 允许两种寻址方式，只有 text 是全局必填。本地固定走已有 sessionId。
  const mandatory = name === REPLY ? keys : ['text'];
  const required = schema?.required;
  if (schema?.type !== 'object' || !Array.isArray(required)
      || mandatory.some((key) => !required.includes(key))
      || required.some((key) => !keys.includes(key))
      || keys.some((key) => schema.properties?.[key]?.type !== 'string')) {
    throw new Error('小 V猫写工具 schema 不匹配');
  }
  for (const key of keys) {
    const rule = schema.properties[key];
    const cap = key === 'content' ? 500 : key === 'text' ? 1000 : Infinity;
    const value = args[key];
    const length = typeof value === 'string' ? value.length : 0;
    if (!length || !value.trim() || length < (rule.minLength ?? 1) || length > Math.min(rule.maxLength ?? Infinity, cap)) {
      throw new Error(`小 V猫写入参数无效（${key}）`);
    }
  }
}

export function createBiliVcat({ open = openUpstream, timeoutMs = TIMEOUT_MS } = {}) {
  return {
    async call(name, args, onWriteAttempt) {
      if (!Object.hasOwn(BILI_VCAT_TOOLS, name)
          || Object.keys(args).some((key) => !BILI_VCAT_TOOLS[name].includes(key))) {
        throw new Error('小 V猫工具或参数不在白名单');
      }
      const writing = name === REPLY || name === DM;
      if (writing && typeof onWriteAttempt !== 'function') throw new Error('小 V猫写入需要记录发送尝试');

      const controller = new AbortController();
      const { signal } = controller;
      let client, timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('小 V猫调用超时'));
          controller.abort();
        }, timeoutMs);
      });
      try {
        return await Promise.race([deadline, (async () => {
          try { client = await open(signal); } catch (error) { throw new Error(connectionNote(error)); }
          if (signal.aborted) {
            void close(client);
            signal.throwIfAborted();
          }
          if (writing) {
            let schema;
            try { schema = await writeSchema(client, name, signal); } catch (error) {
              if (error.message === '小 V猫缺少写工具') throw error;
              throw new Error('小 V猫写工具列表不可用');
            }
            validateWrite(name, args, schema);
            signal.throwIfAborted();
            onWriteAttempt();
            await client.callTool({ name, arguments: args }, undefined, { signal });
            return;
          }
          try {
            const result = await client.callTool({ name, arguments: args }, undefined, { signal });
            return parseLocationResult(result);
          } catch {
            throw new Error('小 V猫定位工具调用失败');
          }
        })()]);
      } finally {
        clearTimeout(timer);
        if (client) void close(client);
      }
    },
  };
}

function assertLocationSuccess(payload) {
  // 检查响应外壳及列表容器。数组里的评论或消息字段属于业务数据。
  const pending = [payload];
  const seen = new Set();
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object' || Array.isArray(node) || seen.has(node)) continue;
    seen.add(node);
    if ((node.error != null && node.error !== false) || (Array.isArray(node.errors) && node.errors.length > 0)
        || node.success === false || node.isError || node.ok === false) {
      throw new Error('小 V猫定位返回错误');
    }
    for (const value of Object.values(node)) if (value && typeof value === 'object') pending.push(value);
  }
}

function parseLocationResult(result) {
  assertLocationSuccess(result);
  const payload = parseToolResultJson(result);
  if (result?.structuredContent === undefined) return payload;
  const texts = (result.content ?? [])
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text);
  // 检查独立 JSON 文本块，也检查被拆成多个块的 JSON。
  const copies = texts.length > 1 ? [...texts, texts.join('\n')] : texts;
  for (const text of copies) {
    let copy;
    try { copy = JSON.parse(text); } catch { continue; }
    assertLocationSuccess(copy);
    if (!isDeepStrictEqual(payload, copy)) throw new Error('小 V猫定位的结构与文本不一致');
  }
  return payload;
}

function rowsOf(payload, key) {
  assertLocationSuccess(payload);
  if (Array.isArray(payload)) return payload;
  const keys = [key, 'items', 'list', 'data'];
  for (const name of keys) {
    if (Array.isArray(payload?.[name])) return payload[name];
    for (const nested of keys) if (Array.isArray(payload?.[name]?.[nested])) return payload[name][nested];
  }
  throw new Error('小 V猫定位响应缺少列表');
}

async function locate(vcat, { op, uid, target, text, commentDate }) {
  if (typeof uid !== 'string' || !uid.trim()) throw new Error('缺少小 V猫账号 uid');
  if (op === 'sendDM') {
    const peer = target.peerUid;
    if (!peer || String(peer) !== String(target.conversationId)) throw new Error('私信会话身份不匹配');
    const sessionId = `${uid}|1|${peer}|0`;
    const messages = rowsOf(await vcat.call(MESSAGES, { sessionId, uid, limit: 1, refresh: false }), 'messages');
    if (!messages.length) throw new Error('小 V猫未定位到私信会话');
    return { name: DM, args: { sessionId, uid, text } };
  }

  const { commentId, workId, commentText } = target;
  if (!commentId || !workId) throw new Error('缺少评论或作品 ID');
  const at = Date.parse(commentDate);
  if (!Number.isFinite(at)) throw new Error('缺少有效评论日期');
  const day = 86_400_000;
  const keyword = Array.from((commentText ?? '').replace(/[\r\n]/g, '').trim()).slice(0, 50).join('');
  const filters = { uids: [uid], startDate: new Date(at - day).toISOString().slice(0, 10),
    endDate: new Date(at + day).toISOString().slice(0, 10), includeAuthor: false, pageSize: 100 };
  for (const search of keyword ? [{ keyword }, {}] : [{}]) {
    for (let page = 1; page <= COMMENT_PAGES; page++) {
      const rows = rowsOf(await vcat.call(COMMENTS, { ...filters, ...search, page }), 'comments');
      if (rows.some((row) => row?.commentId != null && row.postId != null && String(row.commentId) === String(commentId) && String(row.postId) === String(workId))) {
        return { name: REPLY, args: { uid, commentId: String(commentId), content: text } };
      }
    }
  }
  throw new Error('小 V猫未定位到评论');
}

function withChannel(run, channelNote) {
  return run.ok
    ? { ...run, result: { ...run.result, channel: 'maitian', channelNote } }
    : { ...run, channel: 'maitian', channelNote };
}

export async function runBiliWrite({ account, params, markVcatPending }, { runInSpace, vcat = createBiliVcat(), runner }) {
  const run = (p) => runInSpace({ account, params: p }, { runner });
  const fallback = async (note) => withChannel(await run(params), note);
  if (!biliVcatEnabled()) return fallback('小 V猫通道已关闭');
  if (params.op === 'reply' && params.target.parentId != null) return fallback('楼中楼');

  let tool;
  try { tool = await locate(vcat, params); } catch (error) { return fallback(error.message); }

  let prep;
  try { prep = await run({ ...params, stage: 'prepare' }); } catch {
    prep = { ok: true, result: { blocked: 'precheck-error', detail: '准备 runner 出错' } };
  }
  const prepared = prep.result ?? {};
  if (prep.sendAttempted === true || prepared.sendAttempted === true) {
    return readAfterAttempt(run, params, prepared.ctx, 'maitian');
  }
  if (!prep.ok) return withChannel({ ...prep, sendAttempted: false }, '页面准备失败');
  if (prepared.blocked || prepared.loginLost || !prepared.ready || !prepared.ctx
      || prepared.uidSeen !== params.uid || prepared.ctx.me !== params.uid) {
    return withChannel({ ok: true, result: { ...prepared, sendAttempted: false } }, '页面准备未通过');
  }
  if (prepared.ctx.isSub) return fallback('页面识别为楼中楼');

  let attempted = false;
  let markingPending = false;
  try {
    await vcat.call(tool.name, tool.args, () => {
      markingPending = true;
      markVcatPending();
      attempted = true;
    });
  } catch (error) {
    if (markingPending && !attempted) {
      return withChannel({ ok: true, result: { blocked: 'precheck-error', sendAttempted: false,
        detail: '写入前无法记录小 V猫通道' } }, '待发送记录不可用');
    }
    if (!attempted) return fallback(error.message);
  }
  return readAfterAttempt(run, params, prepared.ctx, 'vcat');
}

async function readAfterAttempt(run, params, ctx, channel) {
  let result;
  try {
    const read = await run({ ...params, stage: 'readback', ctx });
    if (read.ok) result = read.result;
  } catch { /* 发送已尝试，runner 异常按待回读处理 */ }
  const readBack = result?.uidSeen === params.uid && result.readBack ? result.readBack
    : { found: false, count: 0, detail: result?.readBack?.detail ?? '回读 runner 失败或账号不匹配' };
  return { ok: true, result: { uidSeen: result?.uidSeen ?? null, sendAttempted: true, readBack, channel } };
}
