import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { VCAT_READ_WHITELIST } from '../integrations/vcat/upstream.mjs';
import { getAccount, setCapability } from '../src/ops/accounts.mjs';
import { openOpsDb } from '../src/ops/db.mjs';
import { ingestSnapshot } from '../src/ops/engage/store.mjs';
import { engageWrite, LEASE_TABLE } from '../src/ops/engage/write.mjs';
import { BILI_VCAT_TOOLS, createBiliVcat, VCAT_BUDGET_MS } from '../src/ops/engage/writers/bili-vcat.mjs';
import { runBiliStage } from '../src/ops/engage/writers/bili.mjs';
import { LEASE_MS, routeWriter, WRITE_TIMEOUT_MS } from '../src/ops/engage/writers/index.mjs';
import { comment, conv, freshDb, tmpDbFile, MIN, T0 } from './helpers/engage-fixtures.mjs';

const ME = '478358005';
const ACCOUNT = { platformCode: 'Bili', uid: ME, spaceName: 'fake-space' };
const MATCH = { commentId: 'r1', postId: 'BV1xx' };
const REPLY = 'vcat_reply_comment';
const DM = 'vcat_send_message';
const COMMENTS = 'vcat_list_comments';
const MESSAGES = 'vcat_get_session_messages';
const SENT = { uidSeen: ME, sendAttempted: true, readBack: { found: true, count: 1, nativeId: 'rp-new' } };
const request = { op: 'reply', targetId: 'Bili:r1', text: '谢谢', idempotencyKey: 'k-reply' };
const dmRequest = { op: 'sendDM', targetId: 'Bili:777', text: '你好', idempotencyKey: 'k-dm' };
const schema = (name, required) => ({ name, inputSchema: { type: 'object', required,
  properties: Object.fromEntries(BILI_VCAT_TOOLS[name].map((key) => [key, { type: 'string' }])) } });
const schemas = [schema(REPLY, ['uid', 'commentId', 'content']), schema(DM, ['text'])];

function fakeUpstream(options = {}) {
  const calls = [], lists = [], connections = [];
  const stats = { closed: 0 };
  const client = {
    async callTool({ name, arguments: args }) {
      calls.push({ name, args });
      if (name === COMMENTS) return options.commentResult ?? { structuredContent: options.commentPayload ?? { comments: options.comments?.(args) ?? [MATCH] } };
      if (name === MESSAGES) return options.messageResult ?? { structuredContent: options.messagePayload ?? { messages: [{ text: '在吗' }] } };
      return options.write ? options.write() : { content: [{ type: 'text', text: '任意内容' }] };
    },
    async listTools() { lists.push(true); return options.list ? options.list() : { tools: schemas }; },
    async close() { stats.closed++; },
  };
  const vcat = createBiliVcat({ timeoutMs: options.timeoutMs ?? 1000, open: async () => {
    connections.push(true);
    if (options.connect) return options.connect(client, connections.length);
    return client;
  } });
  return { vcat, calls, lists, connections, stats,
    writes: () => calls.filter(({ name }) => name === REPLY || name === DM) };
}

function setup(t, upstreamOptions, runOptions = {}) {
  // 所有能力位只在独立的临时测试库里开启。
  const file = tmpDbFile();
  const db = freshDb(file);
  t.after(() => {
    db.close();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
  const account = getAccount(db, `Bili:${ME}`);
  const snap = (kind, rows) => ({ ok: true, platformCode: 'Bili', accountUid: ME, kind,
    fetchedAt: new Date(T0).toISOString(), works: [{ nativeId: 'BV1xx', title: '作品' }],
    scannedWorks: [{ workNativeId: 'BV1xx', complete: true, threadsPartial: false }],
    comments: [], conversations: [], messages: [], ...rows });
  ingestSnapshot(db, account, snap('comments', {}), { now: () => T0 });
  ingestSnapshot(db, account, snap('dms', {}), { now: () => T0 });
  ingestSnapshot(db, account, snap('comments', { comments: [
    comment('r1', { work: 'BV1xx', text: '关键\n字' }), comment('a', { work: 'BV1xx', parent: 'r1', root: 'r1' }),
  ] }), { now: () => T0 + MIN });
  ingestSnapshot(db, account, snap('dms', { conversations: [{ ...conv('777'), peer: { uid: '777', kind: 'user' } }] }), { now: () => T0 + MIN });
  for (const cap of ['reply', 'sendDM']) setCapability(db, account.id, cap, true);

  const fake = fakeUpstream(upstreamOptions);
  const calls = [];
  const now = () => T0 + 2 * MIN;
  const run = (input = request, clock = now) => engageWrite(db, input, {
    now: clock, notify: async () => true,
    runWriter: (args) => routeWriter(args, { vcat: fake.vcat, runner: async ({ params }) => {
      calls.push(params);
      runOptions.inspect?.(params, db);
      if (runOptions.api && params.stage) return { ok: true, result: await runBiliStage(runOptions.api, params) };
      if (params.stage === 'prepare') return runOptions.prepare ?? {
        ok: true, result: { uidSeen: ME, ready: true, ctx: { me: ME, isSub: false } },
      };
      if (params.stage === 'readback' && runOptions.readback) return runOptions.readback();
      return { ok: true, result: SENT };
    } }),
  });
  const action = (id) => db.prepare('SELECT * FROM actions WHERE id = ?').get(id);
  return { db, file, fake, calls, run, action, stages: () => calls.map(({ stage }) => stage) };
}

test('T1 小 V猫评论和私信成功，回读确认并记录通道与回执', async (t) => {
  const s = setup(t, { comments: ({ keyword, page }) => {
    if (keyword) return [{ ...MATCH, postId: 'BVwrong' }];
    return page === 2 ? [MATCH] : [];
  } });
  for (const input of [request, dmRequest]) {
    const result = await s.run(input);
    assert.equal(result.status, 'sent');
    assert.equal(result.channel, 'vcat');
    assert.equal(s.action(result.actionId).channel, 'vcat');
    assert.equal(result.ackedEvents.length, 1);
    const row = s.db.prepare('SELECT handledNote FROM events WHERE id = ?').get(result.ackedEvents[0]);
    assert.equal(row.handledNote, `${input.op} ${result.actionId} via vcat`);
  }
  assert.deepEqual(s.stages(), ['prepare', 'readback', 'prepare', 'readback']);
  assert.deepEqual(s.fake.writes(), [
    { name: REPLY, args: { uid: ME, commentId: 'r1', content: '谢谢' } },
    { name: DM, args: { uid: ME, sessionId: `${ME}|1|777|0`, text: '你好' } },
  ]);
  assert.deepEqual(s.fake.calls.find(({ name }) => name === MESSAGES).args,
    { uid: ME, sessionId: `${ME}|1|777|0`, refresh: false, limit: 1 });
  const scans = s.fake.calls.filter(({ name }) => name === COMMENTS).map(({ args }) => args);
  assert.deepEqual(scans.map(({ keyword, page }) => [keyword, page]),
    [['关键字', 1], ['关键字', 2], ['关键字', 3], [undefined, 1], [undefined, 2]]);
  assert.deepEqual(scans[0], { uids: [ME], keyword: '关键字', startDate: '2026-11-18', endDate: '2026-11-20',
    includeAuthor: false, page: 1, pageSize: 100 });
  assert.equal(s.fake.stats.closed, s.fake.connections.length);
});

test('T2 写工具调用前明确失败，回落且记录原因', async (t) => {
  const cases = [
    ['连接失败', { connect: () => { throw new Error('offline'); } }, /连接不可用/, [undefined]],
    ['鉴权失败', { connect: () => { throw Object.assign(new Error('secret'), { code: 401 }); } }, /HTTP 401/, [undefined]],
    ['无写工具', { list: () => ({ tools: [] }) }, /缺少写工具/, ['prepare', undefined]],
    ['schema 不匹配', { list: () => ({ tools: [schema(REPLY, ['uid', 'commentId'])] }) }, /schema 不匹配/, ['prepare', undefined]],
    ['评论未命中', { comments: () => [] }, /未定位到评论/, [undefined]],
    ['正文超限', {}, /参数无效/, ['prepare', undefined], { ...request, text: '长'.repeat(600) }],
    ['UTF-16 正文超限', {}, /参数无效/, ['prepare', undefined], { ...request, text: '😀'.repeat(251) }],
    ['listTools 超时后晚到', { timeoutMs: 15, list: () => new Promise((resolve) => setTimeout(() => resolve({ tools: schemas }), 40)) },
      /超时/, ['prepare', undefined]],
  ];
  for (const [name, opts, note, stages, input] of cases) {
    await t.test(name, async (t) => {
      const s = setup(t, opts);
      const result = await s.run(input);
      if (opts.timeoutMs) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.deepEqual([result.status, result.channel], ['sent', 'maitian']);
      assert.match(s.action(result.actionId).channelNote, note);
      assert.equal(s.fake.writes().length, 0);
      assert.deepEqual(s.stages(), stages);
    });
  }
});

test('T3 写后结果不明只回读，原键和新键都不再发送', async (t) => {
  const cases = [
    ['写工具超时', () => new Promise(() => {}), { ok: true, result: { uidSeen: ME, readBack: { found: false, count: 0 } } }],
    ['写工具抛错', () => { throw new Error('connection reset'); }],
    ['写工具 isError', () => ({ isError: true })],
    ['写工具非 JSON', () => ({ content: [{ type: 'text', text: 'not json' }] })],
    ['回读多条', () => null, { ok: true, result: { uidSeen: ME, readBack: { found: false, count: 2 } } }, 'readback-count'],
    ['回读 runner 失败', () => null, { ok: false, reason: 'spawn-failed' }],
    ['回读 runner 抛错', () => null, new Error('runner failed')],
    ['回读身份不匹配', () => null, { ok: true, result: { ...SENT, uidSeen: 'other' } }],
  ];
  for (const [name, write, read, expected = 'readback-missing'] of cases) {
    await t.test(name, async (t) => {
      const s = setup(t, { write, timeoutMs: 20 }, { readback: () => {
        if (read instanceof Error) throw read;
        return read ?? { ok: true, result: { uidSeen: ME, readBack: { found: false, count: 0 } } };
      } });
      const first = await s.run();
      assert.deepEqual([first.status, first.reason, first.channel, first.retryable, first.sendAttempted],
        ['needs_readback', expected, 'vcat', false, true]);
      const calls = s.fake.calls.length;
      assert.equal((await s.run()).reason, 'previous-needs-readback');
      assert.equal((await s.run({ ...request, idempotencyKey: 'k-different' })).reason, 'target-needs-readback');
      assert.equal(s.fake.calls.length, calls);
      assert.equal(s.fake.writes().length, 1);
      assert.deepEqual(s.stages(), ['prepare', 'readback']);
    });
  }
});

test('T4 楼中楼与关闭开关走原通道', async (t) => {
  const s = setup(t);
  assert.equal((await s.run({ ...request, targetId: 'Bili:a' })).channel, 'maitian');
  assert.equal(s.fake.calls.length, 0);
  assert.deepEqual(s.stages(), [undefined]);

  const page = setup(t, {}, { prepare: { ok: true, result: { uidSeen: ME, ready: true, ctx: { me: ME, isSub: true } } } });
  assert.equal((await page.run()).channel, 'maitian');
  assert.equal(page.fake.writes().length, 0);
  assert.deepEqual(page.stages(), ['prepare', undefined]);

  const previous = process.env.MAITIAN_BILI_VCAT;
  try {
    for (const value of ['off', 'OFF', '0', 'FaLsE']) {
      process.env.MAITIAN_BILI_VCAT = value;
      const off = setup(t, {}, { inspect: (_, db) => {
        const lease = db.prepare(`SELECT acquiredAt, expiresAt FROM ${LEASE_TABLE} WHERE platformCode = 'Bili'`).get();
        assert.equal(Date.parse(lease.expiresAt) - Date.parse(lease.acquiredAt), WRITE_TIMEOUT_MS.Bili + 2 * MIN);
      } });
      assert.equal((await off.run()).channel, 'maitian');
      assert.equal(off.fake.connections.length, 0);
      assert.deepEqual(off.stages(), [undefined]);
    }
  } finally {
    if (previous === undefined) delete process.env.MAITIAN_BILI_VCAT;
    else process.env.MAITIAN_BILI_VCAT = previous;
  }
});

test('T5 旧库同幂等键的已发私信直接返回 duplicate', async (t) => {
  const s = setup(t);
  s.db.prepare(`INSERT INTO actions (id, op, platformCode, targetId, textHash, idempotencyKey, status, roundKey, createdAt)
    VALUES ('old', 'sendDM', 'Bili', ?, 'legacy-hash', ?, 'sent', '2026-11-19T02', ?)`)
    .run(dmRequest.targetId, dmRequest.idempotencyKey, new Date(T0).toISOString());
  assert.equal((await s.run(dmRequest)).status, 'duplicate');
  assert.equal(s.fake.connections.length, 0);
  assert.deepEqual(s.calls, []);
});

test('T6 其他平台与 B 站处置组沿用原 runner', async () => {
  const fake = fakeUpstream();
  for (const platformCode of ['Douyin', 'Channels', 'XiaoHongShu', 'Bili']) {
    for (const op of platformCode === 'Bili' ? ['delete', 'block'] : ['reply', 'sendDM']) {
      let ran = false;
      await routeWriter({ account: { ...ACCOUNT, platformCode }, params: { op } }, { vcat: fake.vcat, runner: async ({ params }) => {
        ran = true;
        assert.equal(params.op, op);
        assert.equal(params.stage, undefined);
      } });
      assert.equal(ran, true);
    }
  }
  assert.equal(fake.connections.length, 0);
});

test('T7 页面准备拦截，不写入也不回落', async (t) => {
  const cases = [
    [{ ok: true, result: { blocked: 'already-replied' } }, 'already-replied'],
    [{ ok: true, result: { blocked: 'last-is-me' } }, 'last-is-me', dmRequest],
    [{ ok: true, result: { loginLost: true } }, 'login-lost'],
    [{ ok: true, result: { uidSeen: 'other', ready: true, ctx: { me: 'other' } } }, 'uid-mismatch'],
    [{ ok: false, reason: 'spawn-failed' }, 'runner-not-started'],
    [{ ok: false, reason: 'timeout' }, 'precheck-error'],
  ];
  for (const [prepare, reason, input] of cases) {
    const s = setup(t, {}, { prepare });
    const result = await s.run(input);
    assert.deepEqual([result.status, result.reason, result.sendAttempted, result.channel], ['failed', reason, false, 'maitian']);
    assert.equal(s.fake.writes().length, 0);
    assert.deepEqual(s.stages(), ['prepare']);
  }
});

test('T8 小 V猫工具、参数和影子只读白名单守护', async () => {
  assert.deepEqual(Object.keys(BILI_VCAT_TOOLS), [COMMENTS, MESSAGES, REPLY, DM]);
  const fake = fakeUpstream();
  for (const tool of ['vcat_draft_reply', 'vcat_create_reply_comment_task', 'toString']) {
    await assert.rejects(fake.vcat.call(tool, {}), /不在白名单/);
  }
  await assert.rejects(fake.vcat.call(DM, { toUserId: '777' }), /不在白名单/);
  assert.equal(fake.connections.length, 0);
  assert.equal(VCAT_READ_WHITELIST.some((name) => [REPLY, DM].includes(name)), false);
  const shadow = new URL('../integrations/vcat/', import.meta.url);
  for (const file of fs.readdirSync(shadow, { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !/\.[cm]?js$/.test(file.name)) continue;
    assert.doesNotMatch(fs.readFileSync(path.join(file.parentPath, file.name), 'utf8'), /engage\/writers\/bili-vcat\.mjs/);
  }
  assert.doesNotMatch(fs.readFileSync(new URL('../src/ops/engage/writers/bili-vcat.mjs', import.meta.url), 'utf8'), /vcat-client\.mjs/);
});

test('T10 旧库升级补齐通道字段且旧值仍为 NULL', (t) => {
  const file = tmpDbFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const old = freshDb(file);
  old.exec('ALTER TABLE actions DROP COLUMN channel; ALTER TABLE actions DROP COLUMN channelNote');
  old.prepare(`INSERT INTO actions (id, op, platformCode, targetId, textHash, idempotencyKey, status, roundKey, createdAt)
    VALUES ('legacy', 'reply', 'Bili', 'Bili:r1', 'hash', 'key', 'sent', '2026-11-19T02', ?)`).run(new Date(T0).toISOString());
  old.close();
  const db = openOpsDb(file);
  try {
    assert.deepEqual({ ...db.prepare('SELECT channel, channelNote FROM actions WHERE id = ?').get('legacy') },
      { channel: null, channelNote: null });
  } finally { db.close(); }
});

test('T11 B 站写入租约覆盖两次 runner、小 V猫预算和 grace', async (t) => {
  assert.equal(LEASE_MS.Bili, 2 * WRITE_TIMEOUT_MS.Bili + VCAT_BUDGET_MS);
  let held;
  const s = setup(t, {}, { inspect: (_, db) => {
    held = db.prepare(`SELECT * FROM ${LEASE_TABLE} WHERE platformCode = 'Bili'`).get();
  } });
  const result = await s.run();
  assert.equal(result.status, 'sent');
  assert.equal(held.holder, result.actionId);
  assert.equal(Date.parse(held.expiresAt) - Date.parse(held.acquiredAt), LEASE_MS.Bili + 2 * MIN);
  assert.equal(s.db.prepare(`SELECT count(*) n FROM ${LEASE_TABLE}`).get().n, 0);
});

function stageApi(read) {
  return {
    sleep: async () => {},
    async get(url) {
      const u = new URL(url);
      if (u.pathname.endsWith('/nav')) return { code: 0, data: { isLogin: true, mid: ME } };
      if (u.pathname.endsWith('/view')) return { code: 0, data: { aid: '555' } };
      return { code: 0, data: read(u) };
    },
  };
}

test('R1 评论短页漏掉我的直接回复，准备拦截且写工具零次', async (t) => {
  const api = stageApi(() => ({
    page: { count: 2 }, root: { rpid: 'r1', rcount: 2 },
    // 缓存页面漏掉了第二条，那条是我的直接回复。
    replies: [{ rpid: 'peer', parent: 'r1', mid: '9001' }],
  }));
  const s = setup(t, {}, { api });
  const out = await s.run();
  assert.deepEqual([out.status, out.reason, s.fake.writes().length], ['failed', 'thread-incomplete', 0]);
  assert.deepEqual(s.stages(), ['prepare']);
});

test('R1 评论回读短页虽有一条匹配，整楼缺条仍需回读', async (t) => {
  let attempted = false;
  const api = stageApi(() => ({
    page: { count: attempted ? 2 : 0 }, root: { rpid: 'r1', rcount: attempted ? 2 : 0 },
    replies: attempted ? [{ rpid: 'mine', parent: 'r1', mid: ME, content: { message: request.text } }] : [],
  }));
  const s = setup(t, { write: () => { attempted = true; } }, { api });
  const out = await s.run();
  assert.deepEqual([out.status, out.reason], ['needs_readback', 'readback-missing']);
  assert.equal(s.fake.writes().length, 1);
});

function pagedDm({ stuck = false, duplicate = true } = {}) {
  const cursors = [];
  let attempted = false;
  const history = Array.from({ length: 22 }, (_, i) => {
    const seq = i + 10;
    const mine = seq === 31 || (duplicate && seq === 11);
    return { msg_seqno: String(seq), sender_uid: mine ? ME : '777', msg_type: 1, content: JSON.stringify({ content: mine ? dmRequest.text : '在吗' }) };
  }).reverse();
  const api = stageApi((url) => {
    if (!attempted) return { messages: history.slice(-1), has_more: 0 };
    const cursor = url.searchParams.get('end_seqno');
    cursors.push(cursor);
    const rows = cursor && !stuck ? history.filter((m) => Number(m.msg_seqno) < Number(cursor)) : history;
    return { messages: rows.slice(0, 20), has_more: rows.length > 20 ? 1 : 0 };
  });
  return { api, cursors, write: () => { attempted = true; } };
}

test('R2 私信跨页找到两条同文，不误记 sent', async (t) => {
  const { api, cursors, write } = pagedDm();
  const s = setup(t, { write }, { api });
  const out = await s.run(dmRequest);
  assert.deepEqual([out.status, out.reason, out.readBack.count], ['needs_readback', 'readback-count', 2]);
  assert.deepEqual(cursors, [null, '12']);
  assert.equal(s.fake.writes().length, 1);
});

test('R2 私信游标不推进时保留 needs_readback，覆盖基线且唯一时确认 sent', async (t) => {
  for (const [opts, expected] of [[{ stuck: true }, 'needs_readback'], [{ duplicate: false }, 'sent']]) {
    const { api, write } = pagedDm(opts);
    const s = setup(t, { write }, { api });
    assert.equal((await s.run(dmRequest)).status, expected);
    assert.equal(s.fake.writes().length, 1);
  }
});

test('R3 多层定位失败标志及空私信消息均在写工具前回落', async (t) => {
  const cases = [
    ['会话不存在', { messagePayload: { data: { success: false, error: 'session not found', messages: [] } } }, dmRequest],
    ['空消息', { messagePayload: { messages: [] } }, dmRequest],
    ['嵌套 isError', { commentPayload: { comments: [MATCH], data: { flags: { isError: true } } } }, request],
    ['嵌套 error', { messagePayload: { data: { error: 'failed', messages: [{}] } } }, dmRequest],
    ['嵌套 success:false', { commentPayload: { data: { success: false, comments: [MATCH] } } }, request],
    ['工具外层 error', { commentResult: { error: 'failed', structuredContent: { comments: [MATCH] } } }, request],
  ];
  for (const [name, payload, input] of cases) {
    await t.test(name, async (t) => {
      const s = setup(t, payload);
      assert.equal((await s.run(input)).channel, 'maitian');
      assert.equal(s.fake.writes().length, 0);
      assert.deepEqual(s.stages(), [undefined]);
    });
  }
});

test('R4 写工具收到请求时通道已入库，进程退出后回收保留 vcat', async (t) => {
  const s = setup(t);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openOpsDb } from ${JSON.stringify(new URL('../src/ops/db.mjs', import.meta.url).href)};
    import { engageWrite } from ${JSON.stringify(new URL('../src/ops/engage/write.mjs', import.meta.url).href)};
    import { createBiliVcat } from ${JSON.stringify(new URL('../src/ops/engage/writers/bili-vcat.mjs', import.meta.url).href)};
    import { routeWriter } from ${JSON.stringify(new URL('../src/ops/engage/writers/index.mjs', import.meta.url).href)};
    const db = openOpsDb(${JSON.stringify(s.file)});
    const vcat = createBiliVcat({ open: async () => ({
      close() {},
      async listTools() { return { tools: ${JSON.stringify(schemas)} }; },
      async callTool({ name }) {
        if (name === '${COMMENTS}') return { structuredContent: { comments: [${JSON.stringify(MATCH)}] } };
        if (name !== '${REPLY}') process.exit(99);
        process.exit(42);
      },
    }) });
    await engageWrite(db, ${JSON.stringify(request)}, {
      now: () => ${T0 + 2 * MIN}, notify: async () => true,
      runWriter: (args) => routeWriter(args, { vcat, runner: async ({ params }) => {
        if (params.stage !== 'prepare') process.exit(98);
        return { ok: true, result: { uidSeen: '${ME}', ready: true, ctx: { me: '${ME}' } } };
      } }),
    });
  `], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 42, child.stderr);
  const pending = s.db.prepare("SELECT id, status, channel FROM actions WHERE idempotencyKey = ?").get(request.idempotencyKey);
  const out = await s.run(request, () => T0 + 40 * MIN);
  const recovered = s.action(pending.id);
  assert.deepEqual([pending.status, pending.channel, recovered.status, recovered.channel, recovered.sendAttempted],
    ['pending', 'vcat', 'needs_readback', 'vcat', 1]);
  assert.equal(out.reason, 'previous-needs-readback');
  assert.equal(s.fake.writes().length, 0);
});

test('R5 单独 import bili-vcat.mjs 可加载且不依赖 writer index', () => {
  const moduleUrl = new URL('../src/ops/engage/writers/bili-vcat.mjs', import.meta.url);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { createBiliVcat } from ${JSON.stringify(moduleUrl.href)}; createBiliVcat();`], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  assert.doesNotMatch(fs.readFileSync(moduleUrl, 'utf8'), /['"]\.\/index\.mjs['"]/);
});

test('R6 评论定位对比字符串 ID，写工具收到字符串 commentId', async () => {
  const fake = fakeUpstream({ comments: () => [{ commentId: 101, postId: 42 }] });
  const outcome = await routeWriter({
    account: ACCOUNT, markVcatPending() {},
    params: { op: 'reply', uid: ME, text: '谢谢', commentDate: new Date(T0).toISOString(),
      target: { commentId: '101', workId: '42', parentId: null } },
  }, { vcat: fake.vcat, runner: async ({ params }) => ({ ok: true, result: params.stage === 'prepare'
    ? { uidSeen: ME, ready: true, ctx: { me: ME } }
    : SENT }) });
  assert.equal(outcome.result.channel, 'vcat');
  assert.deepEqual(fake.writes(), [{ name: REPLY, args: { uid: ME, commentId: '101', content: '谢谢' } }]);
});

test('R7 prepare 报告已尝试发送时只回读，不再写入或回落', async (t) => {
  const s = setup(t, {}, {
    prepare: { ok: true, result: { uidSeen: ME, sendAttempted: true, blocked: 'precheck-error' } },
    readback: () => ({ ok: false, reason: 'timeout' }),
  });
  const out = await s.run();
  assert.deepEqual([out.status, out.channel, out.sendAttempted], ['needs_readback', 'maitian', true]);
  assert.deepEqual(s.stages(), ['prepare', 'readback']);
  assert.equal(s.fake.writes().length, 0);
});

test('R8 写前租约丢失时停止，不调写工具也不回落', async (t) => {
  const s = setup(t, {}, { inspect: (_, db) => db.exec(`DELETE FROM ${LEASE_TABLE}`) });
  const out = await s.run();
  assert.deepEqual([out.status, out.reason, out.sendAttempted], ['failed', 'precheck-error', false]);
  assert.deepEqual(s.stages(), ['prepare']);
  assert.equal(s.fake.writes().length, 0);
});

function fullReplyPage({ sent = false, extra = true } = {}) {
  const pages = [];
  const read = (url) => {
    const pn = Number(url.searchParams.get('pn'));
    pages.push(pn);
    const after = typeof sent === 'function' ? sent() : sent;
    const rows = Array.from({ length: 20 }, (_, i) => ({ rpid: `peer-${i}`, parent: 'r1', mid: '9001' }));
    if (after) rows[0] = { rpid: 'new', parent: 'r1', mid: ME, content: { message: request.text } };
    if (extra) rows.push({ rpid: 'older', parent: 'r1', mid: ME, content: { message: request.text } });
    return { page: { count: 20 }, root: { rpid: 'r1', rcount: 20 }, replies: rows.slice((pn - 1) * 20, pn * 20) };
  };
  return { pages, read };
}

test('R2-1 评论首屏满 20 条且总数偏小，探到第二页已有我的回复后拦截', async (t) => {
  const { pages, read } = fullReplyPage();
  const s = setup(t, {}, { api: stageApi(read) });
  const out = await s.run();
  assert.deepEqual([out.status, out.reason, s.fake.writes().length], ['failed', 'thread-incomplete', 0]);
  assert.deepEqual(pages, [1, 2]);
});

test('R2-1 评论回读满页再探下一页，有额外条目则不确认送达', async (t) => {
  let sent = false;
  const { pages, read } = fullReplyPage({ sent: true });
  const api = stageApi((url) => sent ? read(url) : { page: { count: 0 }, root: { rpid: 'r1' }, replies: [] });
  const s = setup(t, { write: () => { sent = true; } }, { api });
  const out = await s.run();
  assert.deepEqual([out.status, out.reason, s.fake.writes().length], ['needs_readback', 'readback-missing', 1]);
  assert.deepEqual(pages, [1, 2]);
});

test('R2-1 评论首屏满页、次页为空且数目相符，可以继续发送', async (t) => {
  let sent = false;
  const { pages, read } = fullReplyPage({ sent: () => sent, extra: false });
  const s = setup(t, { write: () => { sent = true; } }, { api: stageApi(read) });
  const out = await s.run();
  assert.equal(out.status, 'sent');
  assert.deepEqual(pages, [1, 2, 1, 2]);
});

test('R2-2 私信发前空列表或缺消息序号，拦截且不回落', async (t) => {
  for (const [name, data] of [
    ['空列表且 has_more=1', { messages: [], has_more: 1 }],
    ['消息缺 msg_seqno', { messages: [{ sender_uid: '777' }], has_more: 0 }],
    ['最新消息序号不可精确表示', { messages: [{ sender_uid: '777', msg_seqno: Number.MAX_SAFE_INTEGER + 1 }] }],
  ]) {
    await t.test(name, async (t) => {
      let sent = false;
      const api = stageApi(() => sent ? { messages: [dmRow(7, ME)], has_more: 0 } : data);
      const s = setup(t, { write: () => { sent = true; } }, { api });
      const out = await s.run(dmRequest);
      assert.deepEqual([out.status, out.reason, out.sendAttempted, s.fake.writes().length], ['failed', 'dm-baseline-untrusted', false, 0]);
      assert.deepEqual(s.stages(), ['prepare']);
    });
  }
});

function dmRow(seq, sender) {
  return { msg_seqno: String(seq), sender_uid: sender, msg_type: 1, content: JSON.stringify({ content: dmRequest.text }) };
}

test('R2-3 私信正数基线前 has_more=0 仍翻页，翻不动保持 needs_readback', async (t) => {
  for (const [name, older, expectedStatus, expectedCount] of [
    ['次页有历史同文与基线', [dmRow(11, ME), dmRow(10, '777')], 'needs_readback', 2],
    ['次页为空且基线未覆盖', [], 'needs_readback', 0],
    ['次页含基线且没有另一条同文', [dmRow(10, '777')], 'sent', 1],
  ]) {
    await t.test(name, async (t) => {
      let sent = false;
      const cursors = [];
      const api = stageApi((url) => {
        if (!sent) return { messages: [dmRow(10, '777')], has_more: 0 };
        const cursor = url.searchParams.get('end_seqno');
        cursors.push(cursor);
        return { messages: cursor ? older : [dmRow(31, ME), dmRow(12, '777')], has_more: 0 };
      });
      const s = setup(t, { write: () => { sent = true; } }, { api });
      const out = await s.run(dmRequest);
      assert.deepEqual([out.status, out.readBack.count], [expectedStatus, expectedCount]);
      assert.deepEqual(cursors, [null, '12']);
      assert.equal(s.fake.writes().length, 1);
    });
  }
});

test('R2-4 定位双份响应有任一显式失败或数据冲突，写工具零次', async (t) => {
  const located = { comments: [MATCH] };
  for (const [name, text] of [
    ['文本外壳显式失败', { data: { success: false, error: 'not found', comments: [] } }],
    ['文本是无报错的冲突数据', { comments: [{ ...MATCH, postId: 'BVwrong' }] }],
    ['文本与结构一致', located],
  ]) {
    await t.test(name, async (t) => {
      const same = text === located;
      const s = setup(t, { commentResult: { structuredContent: located, content: [{ type: 'text', text: JSON.stringify(text) }] } });
      assert.equal((await s.run()).channel, same ? 'vcat' : 'maitian');
      assert.equal(s.fake.writes().length, same ? 1 : 0);
    });
  }
});

test('R2-5 定位检查外壳及列表容器，忽略数据行中的同名字段', async (t) => {
  const s = setup(t, { commentPayload: { data: { comments: [{ ...MATCH, error: '评论中的字段', success: false, isError: true }] } } });
  assert.equal((await s.run()).channel, 'vcat');
  assert.equal(s.fake.writes().length, 1);
});

test('R3-1 私信外层或列表容器 errors 非空，即使有缓存消息也回落且写工具零次', async (t) => {
  const messages = [{ text: '缓存消息' }];
  const errors = [{ message: 'session not found' }];
  const failed = { messages, errors };
  const text = (value) => [{ type: 'text', text: JSON.stringify(value) }];
  for (const [name, messageResult] of [
    ['MCP 响应外层', { errors, structuredContent: { messages } }],
    ['structuredContent 外层', { structuredContent: failed }],
    ['structuredContent 列表容器', { structuredContent: { data: failed } }],
    ['仅 JSON 文本', { content: text(failed) }],
    ['结构与文本一致但都报告失败', { structuredContent: failed, content: text(failed) }],
  ]) {
    await t.test(name, async (t) => {
      const s = setup(t, { messageResult });
      const out = await s.run(dmRequest);
      assert.deepEqual([out.channel, s.fake.writes().length], ['maitian', 0]);
      assert.deepEqual(s.stages(), [undefined]);
    });
  }
});

test('R3-1 业务行同名字段与容器空 errors 不触发回落', async (t) => {
  const message = { text: '在吗', error: '', errors: ['业务字段'], ok: false };
  const payload = { data: { messages: [message], errors: [] } };
  const s = setup(t, { messageResult: { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] } });
  const out = await s.run(dmRequest);
  assert.deepEqual([out.status, out.channel, s.fake.writes().length], ['sent', 'vcat', 1]);
});
