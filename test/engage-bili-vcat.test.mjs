import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { VCAT_READ_WHITELIST } from '../integrations/vcat/upstream.mjs';
import { getAccount, setCapability } from '../src/ops/accounts.mjs';
import { openOpsDb } from '../src/ops/db.mjs';
import { ingestSnapshot } from '../src/ops/engage/store.mjs';
import { engageWrite, LEASE_TABLE } from '../src/ops/engage/write.mjs';
import { BILI_VCAT_TOOLS, createBiliVcat, VCAT_BUDGET_MS } from '../src/ops/engage/writers/bili-vcat.mjs';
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
      if (name === COMMENTS) return { structuredContent: { comments: options.comments?.(args) ?? [MATCH] } };
      if (name === MESSAGES) return { structuredContent: { messages: [] } };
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
  const run = (input = request) => engageWrite(db, input, {
    now, notify: async () => true,
    runWriter: (args) => routeWriter(args, { vcat: fake.vcat, runner: async ({ params }) => {
      calls.push(params);
      runOptions.inspect?.(params, db);
      if (params.stage === 'prepare') return runOptions.prepare ?? {
        ok: true, result: { uidSeen: ME, ready: true, ctx: { me: ME, isSub: false } },
      };
      if (params.stage === 'readback' && runOptions.readback) return runOptions.readback();
      return { ok: true, result: SENT };
    } }),
  });
  const action = (id) => db.prepare('SELECT * FROM actions WHERE id = ?').get(id);
  return { db, fake, calls, run, action, stages: () => calls.map(({ stage }) => stage) };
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
  process.env.MAITIAN_BILI_VCAT = 'off';
  try {
    const off = setup(t);
    assert.equal((await off.run()).channel, 'maitian');
    assert.equal(off.fake.connections.length, 0);
    assert.deepEqual(off.stages(), [undefined]);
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
