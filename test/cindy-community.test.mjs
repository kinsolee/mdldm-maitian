import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {Worker} from 'node:worker_threads';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import worker from '../integrations/cindy/community/node/worker.cjs';

const main = fs.readFileSync(new URL('../integrations/cindy/community/main.js', import.meta.url),'utf8');
const {consume, startConsumer} = vm.runInNewContext(main + '\n({consume, startConsumer})', {setTimeout, clearTimeout});
const cutoff = Date.UTC(2026,11,1);
const iso = n => new Date(cutoff+n).toISOString();

const cutover = iso(0);
const invalidCutovers = [
  '2026-02-29T00:00:00Z',
  '2026-04-31T00:00:00Z',
  '2026-02-31T00:00:00Z',
  '2026-12-01T24:00:00Z',
  '2026-12-01T00:00:00+25:00',
  '2026-12-01T00:00:00+08:60',
];

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'maitian-test-'));
  const source = {inbox:path.join(dir,'inbox'),ops:path.join(dir,'ops')};
  fs.writeFileSync(path.join(dir,'sources.json'),JSON.stringify(source));
  const inbox = new DatabaseSync(source.inbox), ops = new DatabaseSync(source.ops);
  inbox.exec('CREATE TABLE events(id TEXT PRIMARY KEY,type,platform,source,createdAt,receivedAt,subjectId TEXT,conversationId TEXT)');
  ops.exec('CREATE TABLE events(id TEXT PRIMARY KEY,type,platformCode,occurredAt)');
  t.after(() => {inbox.close(); ops.close(); fs.rmSync(dir,{recursive:true,force:true});});
  function add(id, occurred=iso(1), received=iso(2), kind='push', created=iso(2)) {
    inbox.prepare("INSERT INTO events(id,type,platform,source,createdAt,receivedAt) VALUES(?,'comment.created','Bili',?,?,?)").run(id,kind,created,received);
    ops.prepare("INSERT OR IGNORE INTO events VALUES(?,'comment.created','Bili',?)").run(id,occurred);
  }
  const run = (now, generation='first') => worker.operate(dir,'claim',{generation,cutover},() => cutoff+now);
  return {dir,inbox,ops,add,run};
}

test('disabled package and missing capabilities never open the ledger', async () => {
  const deny = new Proxy({}, {get(){throw Error('unexpected host call');}});
  vm.runInNewContext(main,{cindy:deny,setTimeout(){throw Error('unexpected timer');}});
  assert.equal(await consume(deny,null,null),'disabled');
  await assert.rejects(consume({node:{request(){assert.fail();}}},'first',cutover),/MISSING_CAPABILITY/);
});

test('baseline excludes pre-cutover input, backfill, malformed/early occurrence and ingress; duplicates and restart',async t => {
  const {dir,inbox,add,run} = fixture(t);
  add('pre',iso(-1),iso(0));
  assert.equal(run(0).status,'baseline');
  add('late',iso(-1)); add('malformed','invalid'); add('ingress',iso(1),iso(0)); add('created',iso(1),iso(2),'push',iso(0));
  add('backfill',iso(1),iso(2),'backfill'); add('new');
  const host = ledgerHost(dir);
  assert.equal(await consume(host,'first',cutover),'accepted');
  assert.equal(host.published[0].id,'new');
  inbox.prepare('DELETE FROM events WHERE id=?').run('new');
  add('padding',null,iso(2),'backfill'); add('new');
  assert.equal(run(5).status,'idle');
  add('after',iso(5),iso(6));
  assert.equal(run(7,'second').status,'baseline');
  assert.equal(run(8,'second').event.id,'after');
});

test('baseline identity survives source rebuild with new rowid and post-cutover times', t => {
  const {inbox,ops,add,run} = fixture(t);
  add('old-id',iso(-3),iso(-1),'push',iso(-2));
  run(0);
  inbox.exec('DELETE FROM events');
  ops.exec('DELETE FROM events');
  add('padding',null,iso(2),'backfill');
  add('old-id',iso(1),iso(2));
  add('fresh-id');
  assert.equal(run(4).event?.id,'fresh-id');
});

test('push committed during scan setup survives; historical timestamps stay excluded', t => {
  const {dir,inbox,add,run} = fixture(t);
  run(0);
  let now = cutoff + 1;
  const prototype = Object.getPrototypeOf(inbox.prepare('SELECT 1'));
  const all = prototype.all;
  t.mock.method(prototype, 'all', function (...args) {
    if (this.sourceSQL.includes('WHERE rowid>?')) {
      now = cutoff + 3;
      add('historical', iso(-1), iso(2));
      add('concurrent-push', iso(2), iso(3));
    }
    return all.apply(this, args);
  }, {times:1});
  const result = worker.operate(dir, 'claim', {generation:'first',cutover}, () => now);
  assert.equal(result.event?.id, 'concurrent-push');
  worker.operate(dir, 'accept', {requestKey:result.requestKey});
  assert.equal(run(10).status, 'idle');
});

test('competing processes reserve once and retry the same reservation after restart', async t => {
  const {dir,add,run} = fixture(t);
  run(0); add('event');
  const modulePath = fileURLToPath(new URL('../integrations/cindy/community/node/worker.cjs',import.meta.url));
  const start = () => new Promise((resolve,reject) => {
    const process = new Worker(`const {workerData:d,parentPort}=require('node:worker_threads');
      parentPort.postMessage(require(d.modulePath).operate(d.dir,'claim',{generation:'first',cutover:d.cutover},() => d.now));`,
      {eval:true,workerData:{dir,modulePath,cutover,now:cutoff+5}});
    process.once('message',resolve); process.once('error',reject);
  });
  const results = await Promise.all([start(),start()]);
  assert.equal(results[0].event.id,'event');
  assert.deepEqual(results[1],results[0]);
  assert.deepEqual(run(6),results[0]);
  assert.equal(outbox(dir).length,1);
});

function fakeHost(subscriptions = [{}]) {
  const reports = [];
  const progress = [];
  const routines = [];
  const statuses = [];
  const published = [];
  const methods = [];
  let listener;
  const host = {
    reports, progress, routines, statuses, published, methods,
    receipt: () => ({ok:true,accepted:1,duplicate:false}),
    pushSubscriptions: subscriptions => listener({type:'routine-subscriptions',subscriptions}),
    onHostMessage: callback => { listener = callback; },
    send: async message => {
      assert.equal(message.type,'routine-request');
      routines.push(message.action);
      if (message.action === 'status') {
        statuses.push(message.status);
        return {ok:true};
      }
      if (message.action === 'subscriptions') return {ok:true,subscriptions};
      assert.equal(message.action,'publish');
      published.push(JSON.parse(JSON.stringify(message.event)));
      return host.receipt(message.event);
    },
    node: {request: async ({method,params}) => {
      methods.push(method);
      if (method === 'report') reports.push({...params});
      if (method === 'progress') progress.push({...params});
      return {ok:true,result:{status:'idle'}};
    }},
  };
  return host;
}

function ledgerHost(dir, now = () => cutoff + 5) {
  const host = fakeHost();
  const request = host.node.request;
  host.node.request = async args => {
    const fallback = await request(args);
    if (['progress','report'].includes(args.method)) return fallback;
    return {ok:true,result:worker.operate(dir,args.method,args.params,now)};
  };
  return host;
}

function outbox(dir) {
  const db = new DatabaseSync(path.join(dir,'outbox.sqlite'),{readOnly:true});
  try {
    return db.prepare('SELECT * FROM outbox').all().map(row => ({...row}));
  } finally {
    db.close();
  }
}

function fakeTimer() {
  const pending = [];
  return {
    pending,
    schedule: (tick, delay) => {
      const entry = {tick, delay};
      pending.push(entry);
      return entry;
    },
    cancel: entry => {
      const index = pending.indexOf(entry);
      assert.notEqual(index, -1);
      pending.splice(index, 1);
    },
    run: async delay => {
      assert.equal(pending.length, 1);
      const next = pending.shift();
      assert.equal(next.delay, delay);
      await next.tick();
    },
  };
}

test('transient failures back off to the cap and success restores the five-second interval', async () => {
  const host = fakeHost();
  const timer = fakeTimer();
  const request = host.node.request;
  const fail = args => {
    if (args.method === 'claim') throw Error('private diagnostic text');
    return request(args);
  };
  host.node.request = fail;
  await startConsumer(() => host, 'first', cutover, timer.schedule);
  const delays = [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000];
  for (const delay of delays.slice(0, -1)) await timer.run(delay);
  assert.deepEqual(host.reports, delays.map((nextRetryMs, index) => ({
    code: 'LEDGER_UNAVAILABLE', phase: 'claim', attempt: index + 1, nextRetryMs, permanent: false,
  })));
  host.node.request = request;
  await timer.run(300000);
  host.node.request = fail;
  await timer.run(5000);
  assert.equal(host.reports.at(-1).attempt, 1);
  assert.equal(timer.pending[0].delay, 5000);
});

test('ledger validation errors stop the timer', async () => {
  for (const code of ['LEDGER_INVALID','CUTOVER_INVALID','CUTOVER_MISMATCH']) {
    const host = fakeHost();
    const request = host.node.request;
    host.node.request = async args => args.method === 'claim'
      ? {ok:false,errorCode:'PROTOCOL_ERROR',data:{code}} : request(args);
    const timer = fakeTimer();
    await startConsumer(() => host,'first',cutover,timer.schedule);
    assert.deepEqual(host.reports,[{code,phase:'claim',attempt:1,nextRetryMs:null,permanent:true}]);
    assert.deepEqual(timer.pending,[]);
  }
});

test('report transport failures still retry and only print the classified error', async () => {
  const messages = [];
  const start = vm.runInNewContext(main + '\nstartConsumer', {
    setTimeout, clearTimeout,

    console: {error: (...args) => messages.push(args.join(' '))},
  });
  const host = fakeHost();
  host.node.request = async () => { throw Error('private RPC error'); };
  const timer = fakeTimer();
  await start(() => host, 'first', cutover, timer.schedule);
  assert.deepEqual(messages, ['[maitian-community] STARTED progress',
    '[maitian-community] LEDGER_UNAVAILABLE claim']);
  assert.equal(timer.pending[0].delay, 5000);
});

test('report RPC rejects extra fields and arbitrary strings and never opens the ledger', t => {
  const {dir} = fixture(t);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const safe = {code:'PUBLISH_FAILED',phase:'publish',attempt:1,nextRetryMs:5000,permanent:false};
  const rpc = (method, params) => worker.handleRequest(dir, JSON.stringify({id:1,method,params}));
  assert.deepEqual(rpc('report',safe).result,{status:'reported'});
  assert.equal(stderr.mock.calls[0].arguments[0], '[maitian-community] ' + JSON.stringify(safe) + '\n');
  for (const [code,phase] of [['STATUS_TIMEOUT','status'],['SUBSCRIPTIONS_TIMEOUT','subscriptions']]) {
    const timeout = {...safe,code,phase};
    assert.deepEqual(rpc('report',timeout).result,{status:'reported'});
    assert.equal(stderr.mock.calls.at(-1).arguments[0], '[maitian-community] ' + JSON.stringify(timeout) + '\n');
  }
  for (const params of [
    {...safe, detail:'private string'},
    {...safe, code:'private string'},
    {...safe, phase:'private string'},
    {...safe, code:'LEDGER_TIMEOUT', phase:'report'},
    {...safe, attempt:'private string'},
  ]) {
    assert.equal(rpc('report',params).error.data.code,'INVALID_REPORT');
    assert.equal(stderr.mock.calls.at(-1).arguments[0],'[maitian-community] {"code":"INVALID_REPORT","phase":"report"}\n');
  }
  assert.equal(rpc('private string',{}).error.data.code,'INVALID_REQUEST');
  assert.equal(stderr.mock.calls.at(-1).arguments[0],'[maitian-community] {"code":"INVALID_REQUEST","phase":"unknown"}\n');
  assert.equal(fs.existsSync(path.join(dir,'outbox.sqlite')),false);
});

test('fixed cutover keeps gap pushes even with interleaved old rows and filters backfill and early occurrence', t => {
  const {dir, add, run} = fixture(t);
  add('before', iso(-1), iso(0), 'push', iso(-1));
  add('gap');
  add('interleaved-before', iso(-1), iso(0), 'push', iso(-1));
  add('backfill', iso(1), iso(2), 'backfill');
  add('early-occurrence', iso(-1));
  add('invalid-received', iso(1), 'invalid');
  assert.equal(run(500).status,'baseline');
  const claim = run(501);
  assert.equal(claim.event.id,'gap');
  worker.operate(dir,'accept',{requestKey:claim.requestKey});
  assert.equal(run(502).status,'idle');
  assert.equal(run(503).status,'idle');
});

test('invalid, future and mismatched cutovers never change the epoch', t => {
  const {dir, add, run} = fixture(t);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const claim = (generation, cutover) => worker.operate(dir,'claim',{generation,cutover},() => cutoff+5);
  for (const date of [null,'invalid','2026-12-01T00:00:00',iso(10),...invalidCutovers]) {
    assert.throws(() => claim('first',date),/CUTOVER_INVALID/);
  }
  const ledger = new DatabaseSync(path.join(dir,'outbox.sqlite'),{readOnly:true});
  try {
    assert.equal(ledger.prepare("SELECT name FROM sqlite_schema WHERE name='epochs'").get(),undefined);
  } finally {
    ledger.close();
  }
  add('gap');
  assert.equal(run(5).status,'baseline');
  for (const generation of ['first','new']) {
    assert.throws(() => claim(generation,iso(1)),/CUTOVER_MISMATCH/);
  }
  const response = worker.handleRequest(dir, JSON.stringify({
    id:1, method:'claim', params:{generation:'new',cutover:iso(-1)},
  }));
  assert.equal(response.error.data.code,'CUTOVER_MISMATCH');
  assert.equal(stderr.mock.calls.at(-1).arguments[0],'[maitian-community] {"code":"CUTOVER_MISMATCH","phase":"claim"}\n');
  assert.equal(run(6).event.id,'gap');
});

test('staging validates the calendar and replaces only the two release constants', t => {
  const {dir} = fixture(t);
  const script = fileURLToPath(new URL('../scripts/stage-community-consumer.mjs', import.meta.url));
  const destination = path.join(dir,'staged');
  const run = cutover => spawnSync(process.execPath,[script,destination,cutover],{encoding:'utf8'});
  for (const text of [...invalidCutovers,'2999-01-01T00:00:00Z']) {
    assert.equal(run(text).status,1,text);
    assert.equal(fs.existsSync(destination),false,text);
  }
  const leapDay = '2024-02-29T09:10:11.1+08:00';
  const result = run(leapDay);
  assert.equal(result.status,0,result.stderr);
  const staged = fs.readFileSync(path.join(destination,'main.js'),'utf8');
  assert.match(staged,/^const activation = "[0-9a-f-]{36}";$/m);
  assert.ok(staged.includes(`const cutover = "${leapDay}";`));
  assert.equal(staged.replace(/^const activation = .+;$/m,'const activation = null;')
    .replace(`const cutover = "${leapDay}";`,'const cutover = null;'),main);
  for (const file of ['ghost.json','node/cutover.cjs','node/worker.cjs']) {
    assert.deepEqual(fs.readFileSync(path.join(destination,file)),
      fs.readFileSync(new URL('../integrations/cindy/community/' + file,import.meta.url)));
  }
  assert.equal(worker.operate(dir,'claim',{generation:'leap-day',cutover:leapDay}).status,'baseline');
});

test('existing ledger retains its stored legacy cutoff and cursor on upgrade', t => {
  const {dir,add} = fixture(t);
  const ledger = new DatabaseSync(path.join(dir,'outbox.sqlite'));
  ledger.exec('CREATE TABLE epochs(generation TEXT PRIMARY KEY, cutoff INTEGER, cursor INTEGER)');
  ledger.prepare('INSERT INTO epochs VALUES(?,?,?)').run('legacy',cutoff,1);
  ledger.close();
  add('already-scanned');
  add('after-cursor');
  assert.throws(() => worker.operate(dir,'claim',{generation:'new',cutover:iso(1)},() => cutoff+5),
    /CUTOVER_MISMATCH/);
  const claim = worker.operate(dir,'claim',{generation:'legacy',cutover:'2026-12-01T08:00:00+08:00'},() => cutoff+5);
  assert.equal(claim.event.id,'after-cursor');
  const check = new DatabaseSync(path.join(dir,'outbox.sqlite'),{readOnly:true});
  try {
    const rows = check.prepare('SELECT generation,cutoff,cursor FROM epochs').all();
    assert.deepEqual(rows.map(row => ({...row})),[{generation:'legacy',cutoff,cursor:1}]);
  } finally {
    check.close();
  }
});

test('NULL occurrence uses only inbox creation and arrival timestamps', t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('historical',iso(-1));
  add('equal-cutoff',iso(0));
  add('malformed','invalid');
  add('null-occurrence',null);
  const claim = run(5);
  assert.equal(claim.event.id,'null-occurrence');
  assert.equal(claim.event.occurredAt,null);
  worker.operate(dir,'accept',{requestKey:claim.requestKey});
  assert.equal(run(6).status,'idle');
});

test('missing ops event holds the cursor, then expires with a redacted report', t => {
  const {dir,ops,add,run} = fixture(t);
  const stderr = t.mock.method(process.stderr,'write',() => true);
  run(0);
  add('private-missing-event');
  add('following-event');
  ops.prepare('DELETE FROM events WHERE id=?').run('private-missing-event');
  assert.equal(run(5).status,'idle');
  assert.equal(run(600002).status,'idle');
  assert.equal(stderr.mock.callCount(),0);
  const ledger = new DatabaseSync(path.join(dir,'outbox.sqlite'),{readOnly:true});
  try {
    assert.equal(ledger.prepare('SELECT cursor FROM epochs').get().cursor,0);
    const claim = run(600003);
    assert.equal(claim.event.id,'following-event');
    assert.equal(ledger.prepare('SELECT cursor FROM epochs').get().cursor,1);
    assert.deepEqual(stderr.mock.calls.map(call => call.arguments[0]),[
      '[maitian-community] {"code":"EVENT_SKIPPED","phase":"claim","attempt":1,"nextRetryMs":5000,"permanent":false}\n',
    ]);
  } finally {
    ledger.close();
  }
});

test('missing ops event can be delivered when its source row arrives before expiry', t => {
  const {ops,add,run} = fixture(t);
  run(0);
  add('delayed');
  ops.prepare('DELETE FROM events WHERE id=?').run('delayed');
  add('following');
  assert.equal(run(5).status,'idle');
  ops.prepare('INSERT INTO events VALUES(?,?,?,?)').run('delayed','comment.created','Bili',null);
  assert.equal(run(6).event.id,'delayed');
});

test('a future creation, arrival or occurrence blocks scanning until eligible', t => {
  for (const [occurred,received,created] of [
    [iso(5),iso(2),iso(2)],
    [iso(1),iso(5),iso(2)],
    [iso(1),iso(2),iso(5)],
  ]) {
    const {add,run} = fixture(t);
    run(0);
    add('future',occurred,received,'push',created);
    add('following');
    assert.equal(run(4).status,'idle');
    assert.equal(run(5).event.id,'future');
  }
});

test('mismatched accept keys permanently stop scheduling and report host status', async t => {
  const stderr = t.mock.method(process.stderr,'write',() => true);
  const {dir,add,run} = fixture(t);
  run(0);
  add('event');
  const host = ledgerHost(dir);
  const timer = fakeTimer();
  const request = host.node.request;
  host.node.request = async ({method,params}) => {
    if (method !== 'accept') return request({method,params});
    const reply = worker.handleRequest(dir,JSON.stringify({id:1,method,params:{requestKey:'other'}}));
    return {ok:false,errorCode:'PROTOCOL_ERROR',data:reply.error.data};
  };
  await startConsumer(() => host,'first',cutover,timer.schedule);
  assert.deepEqual(host.reports, [{code:'LEDGER_INVALID',phase:'accept',attempt:1,nextRetryMs:null,permanent:true}]);
  assert.deepEqual(host.statuses,['listening','error']);
  assert.deepEqual(timer.pending,[]);
  assert.equal(run(6).event.id,'event');
  assert.deepEqual(stderr.mock.calls.map(call => call.arguments[0]),
    ['[maitian-community] {"code":"LEDGER_INVALID","phase":"accept"}\n']);
});

test('terminal acknowledgement is idempotent and preserves the strongest outcome', t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('accepted');
  add('ignored');
  const accept = requestKey => worker.operate(dir,'accept',{requestKey});
  const finish = (requestKey,status) => worker.operate(dir,'finish',{requestKey,status});
  const accepted = run(5).requestKey;
  assert.deepEqual(accept(accepted),{status:'accepted'});
  assert.deepEqual(accept(accepted),{status:'accepted'});
  assert.deepEqual(finish(accepted,'not_accepted'),{status:'accepted'});
  const ignored = run(6).requestKey;
  assert.throws(() => finish(ignored,'unknown'),/LEDGER_INVALID/);
  assert.throws(() => finish('wrong','not_accepted'),/LEDGER_INVALID/);
  assert.throws(() => worker.operate(dir,'accept',{requestKey:ignored,eventId:'wrong-event'}),/LEDGER_INVALID/);
  assert.deepEqual(finish(ignored,'not_accepted'),{status:'not_accepted'});
  assert.deepEqual(finish(ignored,'not_accepted'),{status:'not_accepted'});
  assert.throws(() => finish(ignored,'unpublishable'),/LEDGER_INVALID/);
  assert.deepEqual(finish(ignored,'duplicate_unconfirmed'),{status:'duplicate_unconfirmed',upgraded:true});
  assert.deepEqual(finish(ignored,'not_accepted'),{status:'duplicate_unconfirmed'});
  assert.deepEqual(accept(ignored),{status:'accepted',upgraded:true});
  assert.deepEqual(finish(ignored,'duplicate_unconfirmed'),{status:'accepted'});
  assert.equal(run(7).status,'idle');
});

test('reactivating an older generation produces a permanent error without replacing the latest epoch', async t => {
  const {dir,run} = fixture(t);
  assert.equal(run(0).status,'baseline');
  assert.equal(run(1,'second').status,'baseline');
  const stderr = t.mock.method(process.stderr,'write',() => true);
  const host = fakeHost();
  const request = host.node.request;
  host.node.request = async args => {
    if (args.method === 'report' || args.method === 'progress') return request(args);
    const result = worker.handleRequest(dir,JSON.stringify({id:1,...args}));
    return {ok:false,errorCode:'PROTOCOL_ERROR',data:result.error.data};
  };
  const timer = fakeTimer();
  await startConsumer(() => host,'first',cutover,timer.schedule);
  assert.deepEqual(host.reports,[{code:'GENERATION_REUSED',phase:'claim',attempt:1,nextRetryMs:null,permanent:true}]);
  assert.deepEqual(timer.pending,[]);
  assert.equal(run(2,'second').status,'idle');
  assert.equal(stderr.mock.calls[0].arguments[0],'[maitian-community] {"code":"GENERATION_REUSED","phase":"claim"}\n');
});

test('excessively future timestamps are skipped and reported so the next valid event can be claimed', t => {
  const stderr = t.mock.method(process.stderr,'write',() => true);
  const farFuture = new Date(Date.UTC(2027,11,1)).toISOString();
  for (const [occurred,received,created] of [
    [iso(1),farFuture,iso(2)],
    [iso(1),iso(2),farFuture],
    [farFuture,iso(2),iso(2)],
  ]) {
    const {add,run} = fixture(t);
    run(0);
    add('private-future-event',occurred,received,'push',created);
    add('normal-event');
    assert.equal(run(5).event.id,'normal-event');
  }
  assert.deepEqual(stderr.mock.calls.map(call => call.arguments[0]),Array(3).fill(
    '[maitian-community] {"code":"EVENT_SKIPPED","phase":"claim","attempt":1,"nextRetryMs":5000,"permanent":false}\n'));
});

test('a timestamp one minute ahead remains pending until the clock catches up', t => {
  const {add,run} = fixture(t);
  run(0);
  add('slightly-future',iso(1),iso(60002));
  add('normal-event');
  assert.equal(run(2).status,'idle');
  assert.equal(run(60001).status,'idle');
  assert.equal(run(60002).event.id,'slightly-future');
});

const fastTimeouts = {routine:5,publish:5,ledger:5,report:5};
const neverSettles = () => new Promise(() => {});

test('progress RPC accepts only whitelisted fields and never opens the ledger', t => {
  const {dir} = fixture(t);
  const stderr = t.mock.method(process.stderr,'write',() => true);
  const rpc = params => worker.handleRequest(dir,JSON.stringify({id:1,method:'progress',params}));
  for (const params of [
    {code:'STARTED',version:'10.20.300'}, {code:'NO_SUBSCRIPTION'}, {code:'LOOKUP_ID_TOO_LONG'}, {code:'NOT_ACCEPTED'}, {code:'DUPLICATE_UNCONFIRMED'}, {code:'OUTCOME_UPGRADED'}, {code:'EVENT_ID_TOO_LONG'}, {code:'PUBLISHED'}, {code:'ACCEPTED'},
    ...['baseline','idle','selected'].map(status => ({code:'CLAIMED',status})),
  ]) {
    assert.deepEqual(rpc(params).result,{status:'reported'});
    assert.equal(stderr.mock.calls.at(-1).arguments[0],'[maitian-community] '+JSON.stringify(params)+'\n');
  }
  for (const params of [
    {code:'STARTED',version:'private'}, {code:'STARTED',version:'0000000000000000000.1.2'},
    {code:'CLAIMED',status:'unknown'},
    {code:'PUBLISHED',requestKey:'private'}, {code:'private'}, {code:'STARTED'},
  ]) assert.equal(rpc(params).error.data.code,'INVALID_REPORT');
  assert.equal(fs.existsSync(path.join(dir,'outbox.sqlite')),false);
});


test('published payload uses the full stable ID and only the approved metadata', async () => {
  const host = fakeHost();
  const responses = [
    {id:'platform:comment:full-id',type:'comment.created',platform:'Bili',occurredAt:iso(1),receivedAt:iso(2)},
    {id:'platform:dm:full-id',type:'dm.received',platform:'Bili',occurredAt:null,receivedAt:iso(2)},
  ];
  const request = host.node.request;
  host.node.request = async args => args.method === 'claim' ? {
    ok:true,result:{requestKey:'private-request-key',event:{
      ...responses.shift(),
      text:'private comment', username:'private name', session:'private session', path:'/private/source',
    }},
  } : request(args);
  await consume(host,'first',cutover);
  await consume(host,'first',cutover);
  assert.deepEqual(host.published,[
    {
      id:'platform:comment:full-id',type:'maitian.interaction',occurredAt:cutoff+1,subject:'Bili 新评论',
      data:{eventId:'platform:comment:full-id',eventType:'comment.created',platform:'Bili',occurredAt:iso(1),receivedAt:iso(2),subjectId:'',conversationId:''},
    },
    {
      id:'platform:dm:full-id',type:'maitian.interaction',occurredAt:cutoff+2,subject:'Bili 新私信',
      data:{eventId:'platform:dm:full-id',eventType:'dm.received',platform:'Bili',occurredAt:'',receivedAt:iso(2),subjectId:'',conversationId:''},
    },
  ]);
  const manifest = JSON.parse(fs.readFileSync(new URL('../integrations/cindy/community/ghost.json',import.meta.url)));
  const [declaration] = manifest.routineEvents.events;
  assert.deepEqual(declaration.fields,['eventType','platform']);
  for (const event of host.published) {
    assert.equal(event.type,declaration.type);
    assert.ok(declaration.fields.every(field => Object.hasOwn(event.data,field)));
  }
});

test('publishes usable inbox lookup IDs and blanks overlong IDs, including during retry', async t => {
  const {dir,inbox,ops,add,run} = fixture(t);
  run(0);
  add('comment');
  add('dm');
  const maxLengthId = 'c'.repeat(200);
  inbox.prepare('UPDATE events SET subjectId=? WHERE id=?').run(maxLengthId,'comment');
  inbox.prepare("UPDATE events SET type='dm.received',subjectId=?,conversationId=? WHERE id=?")
    .run('x'.repeat(201),'conversation-key','dm');
  ops.prepare("UPDATE events SET type='dm.received' WHERE id='dm'").run();
  const host = ledgerHost(dir);
  const progress = [];
  const consumeOne = () => consume(host,'first',cutover,{progress:entry => progress.push(entry)});
  await consumeOne();
  host.receipt = () => ({ok:false});
  await assert.rejects(consumeOne(),/PUBLISH_FAILED/);
  host.receipt = () => ({ok:true,duplicate:true});
  await consumeOne();
  assert.deepEqual(host.published.map(({data}) => [data.subjectId,data.conversationId]),[
    [maxLengthId,''], ['', 'conversation-key'], ['', 'conversation-key'],
  ]);
  assert.equal(progress.filter(entry => entry.code === 'LOOKUP_ID_TOO_LONG').length,2);
});

test('positive accepted count acknowledges the ledger on the first publish', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('event');
  const host = ledgerHost(dir);
  host.receipt = () => ({ok:true,accepted:2,duplicate:false});
  assert.equal(await consume(host,'first',cutover),'accepted');
  assert.equal(await consume(host,'first',cutover),'idle');
  assert.equal(host.methods.filter(method => method === 'accept').length,1);
  assert.deepEqual(outbox(dir).map(row => [row.eventId,row.status,row.task]),[['event','accepted',null]]);
});

test('an ignored private message does not replay or block a following comment', async t => {
  const {dir,inbox,ops,add,run} = fixture(t);
  run(0);
  add('dm');
  add('comment');
  inbox.prepare("UPDATE events SET type='dm.received' WHERE id='dm'").run();
  ops.prepare("UPDATE events SET type='dm.received' WHERE id='dm'").run();
  const host = ledgerHost(dir);
  let sawPrivateMessage = false;
  // The host stores a receipt even when the comment filter ignores the private message.
  host.receipt = event => {
    if (event.data.eventType === 'comment.created') return {ok:true,accepted:1,duplicate:false};
    const duplicate = sawPrivateMessage;
    sawPrivateMessage = true;
    return {ok:true,accepted:0,duplicate};
  };
  const timer = fakeTimer();
  await startConsumer(() => host,'first',cutover,timer.schedule);
  assert.deepEqual(host.progress.filter(entry => entry.code === 'NOT_ACCEPTED'),[{code:'NOT_ACCEPTED'}]);
  assert.equal(outbox(dir)[0].status,'not_accepted');
  await timer.run(5000);
  await timer.run(5000);
  assert.deepEqual(host.published.map(event => event.id),['dm','comment']);
  assert.deepEqual(outbox(dir).map(row => [row.eventId,row.status]),[
    ['dm','not_accepted'],['comment','accepted'],
  ]);
});

test('consecutive zero-acceptance receipts still advance to each subsequent event', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  for (const id of ['first','second','third']) add(id);
  const host = ledgerHost(dir);
  host.receipt = () => ({ok:true,accepted:0,duplicate:false});
  const timer = fakeTimer();
  await startConsumer(() => host,'first',cutover,timer.schedule);
  for (let i = 0; i < 3; i++) await timer.run(5000);
  assert.deepEqual(host.published.map(event => event.id),['first','second','third']);
  assert.deepEqual(outbox(dir).map(row => row.status),Array(3).fill('not_accepted'));
});

test('invalid acceptance counts fail without recording delivery or duplicate outcomes', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('event');
  const host = ledgerHost(dir);
  for (const accepted of [-1,0.5,'1']) {
    host.receipt = () => ({ok:true,accepted,duplicate:true});
    await assert.rejects(consume(host,'first',cutover),/PUBLISH_FAILED/);
    assert.equal(outbox(dir)[0].status,'unknown');
  }
  assert.deepEqual(host.published.map(event => event.id),Array(3).fill('event'));
  assert.equal(host.methods.some(method => method === 'accept' || method === 'finish'),false);
});

test('a duplicate on a fresh reservation does not establish acceptance', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('event');
  const host = ledgerHost(dir);
  host.receipt = () => ({ok:true,accepted:0,duplicate:true});
  assert.equal(await consume(host,'first',cutover),'duplicate_unconfirmed');
  assert.equal(await consume(host,'first',cutover),'idle');
  assert.equal(host.methods.includes('accept'),false);
  assert.equal(outbox(dir)[0].status,'duplicate_unconfirmed');
});

test('concurrent consumers settle the same reservation without losing positive delivery evidence', async t => {
  const accepted = {ok:true,accepted:1,duplicate:false};
  const ignored = {ok:true,accepted:0,duplicate:false};
  const duplicate = {ok:true,accepted:0,duplicate:true};
  for (const [firstReceipt,secondReceipt,firstStatus,secondProgress] of [
    [accepted,ignored,'accepted',[]],
    [accepted,duplicate,'accepted',[]],
    [ignored,accepted,'not_accepted',['OUTCOME_UPGRADED']],
    [duplicate,accepted,'duplicate_unconfirmed',['OUTCOME_UPGRADED']],
  ]) {
    const {dir,add,run} = fixture(t);
    run(0);
    add('event');
    const start = () => {
      const host = ledgerHost(dir);
      const publishing = Promise.withResolvers();
      const response = Promise.withResolvers();
      host.receipt = event => {
        publishing.resolve(event.id);
        return response.promise;
      };
      const progress = [];
      const completion = consume(host,'first',cutover,{progress:record => progress.push(record)});
      return {publishing:publishing.promise,response,completion,progress};
    };
    const first = start();
    const second = start();
    assert.deepEqual(await Promise.all([first.publishing,second.publishing]),['event','event']);
    assert.equal(outbox(dir).length,1);
    first.response.resolve(firstReceipt);
    assert.equal(await first.completion,firstStatus);
    second.response.resolve(secondReceipt);
    assert.equal(await second.completion,'accepted');
    assert.equal(outbox(dir)[0].status,'accepted');
    assert.deepEqual(second.progress.map(record => record.code).filter(code => code === 'OUTCOME_UPGRADED'),secondProgress);
    assert.equal(run(6).status,'idle');
  }
});

test('event ID length uses the host UTF-16 limit and skips an overlong event', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  const validId = '麥'.repeat(254) + '🌾';
  const overlongId = validId + 'a';
  add(overlongId);
  add(validId);
  const host = ledgerHost(dir);
  const timer = fakeTimer();
  await startConsumer(() => host,'first',cutover,timer.schedule);
  assert.deepEqual(host.published,[]);
  assert.deepEqual(host.progress.filter(entry => entry.code === 'EVENT_ID_TOO_LONG'),[{code:'EVENT_ID_TOO_LONG'}]);
  assert.deepEqual(outbox(dir).map(row => [row.eventId,row.status]),[[overlongId,'unpublishable']]);
  await timer.run(5000);
  assert.equal(host.published[0].id,validId);
  assert.equal(host.published[0].data.eventId,validId);
  assert.equal(outbox(dir)[1].status,'accepted');
});

test('an ignored event with a lost first receipt becomes duplicate_unconfirmed on retry', async t => {
  for (const [failure,code] of [
    [() => ({ok:false,error:'private host failure'}),'PUBLISH_FAILED'],
    [() => {throw Error('private host failure');},'PUBLISH_FAILED'],
    [neverSettles,'PUBLISH_TIMEOUT'],
  ]) {
    const {dir,add,run} = fixture(t);
    run(0);
    add('event');
    const host = ledgerHost(dir);
    const ignoredReceipts = new Set();
    host.receipt = event => {
      if (ignoredReceipts.has(event.id)) return {ok:true,accepted:0,duplicate:true};
      // A paused automation writes the ignored receipt before the response is lost.
      ignoredReceipts.add(event.id);
      return failure();
    };
    const timer = fakeTimer();
    await startConsumer(() => host,'first',cutover,timer.schedule,fastTimeouts);
    const [reservation] = outbox(dir);
    assert.equal(reservation.status,'unknown');
    assert.deepEqual(host.reports,[{code,phase:'publish',attempt:1,nextRetryMs:5000,permanent:false}]);
    assert.equal(host.methods.includes('accept'),false);
    assert.equal(host.methods.includes('finish'),false);
    await timer.run(5000);
    await timer.run(5000);
    assert.deepEqual(host.published.map(event => event.id),['event','event']);
    assert.equal(host.methods.includes('accept'),false);
    assert.equal(host.methods.filter(method => method === 'finish').length,1);
    assert.deepEqual(host.progress.filter(entry => entry.code === 'DUPLICATE_UNCONFIRMED'),[
      {code:'DUPLICATE_UNCONFIRMED'},
    ]);
    assert.deepEqual(outbox(dir),[{...reservation,status:'duplicate_unconfirmed'}]);
  }
});

test('an unknown reservation older than 20 hours permanently stops without publishing', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('event');
  const reservation = run(5);
  const twentyHours = 20*60*60*1000;
  assert.deepEqual(run(5+twentyHours),reservation);
  const host = ledgerHost(dir,() => cutoff+5+twentyHours+1);
  const timer = fakeTimer();
  await startConsumer(() => host,'first',cutover,timer.schedule);
  assert.deepEqual(host.published,[]);
  assert.deepEqual(host.reports,[{
    code:'PREVIOUS_DELIVERY_STALE',phase:'claim',attempt:1,nextRetryMs:null,permanent:true,
  }]);
  assert.deepEqual(timer.pending,[]);
  assert.deepEqual(host.statuses,['listening','error']);
  assert.equal(outbox(dir)[0].status,'unknown');
});

test('without subscriptions a stale unknown reservation stops the pending retry path', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('event');
  run(5);
  const host = ledgerHost(dir,() => cutoff+5+20*60*60*1000+1);
  const send = host.send;
  host.send = message => message.action === 'subscriptions'
    ? Promise.resolve({ok:true,subscriptions:[]}) : send(message);
  const timer = fakeTimer();
  await startConsumer(() => host,'first',cutover,timer.schedule);
  assert.deepEqual(host.published,[]);
  assert.deepEqual(host.reports,[{
    code:'PREVIOUS_DELIVERY_STALE',phase:'pending',attempt:1,nextRetryMs:null,permanent:true,
  }]);
  assert.equal(host.methods.includes('claim'),false);
  assert.deepEqual(host.statuses,['listening','error']);
  host.pushSubscriptions([{events:['maitian.interaction']}]);
  assert.deepEqual(timer.pending,[]);
  assert.equal(outbox(dir)[0].status,'unknown');
});

test('legacy outbox upgrades, preserving accepted and unresolved records', t => {
  const {dir,add,run} = fixture(t);
  const db = new DatabaseSync(path.join(dir,'outbox.sqlite'));
  db.exec(`CREATE TABLE epochs(generation TEXT PRIMARY KEY, cutoff INTEGER, cursor INTEGER);
    CREATE TABLE outbox(requestKey TEXT PRIMARY KEY,eventId TEXT,target TEXT,action TEXT,
      status TEXT NOT NULL,task TEXT,UNIQUE(target,eventId,action));`);
  db.prepare('INSERT INTO epochs VALUES(?,?,?)').run('first',cutoff,0);
  const insert = db.prepare("INSERT INTO outbox VALUES(?,?,'old-target','notify',?,?)");
  insert.run('accepted-key','accepted-event','accepted','old-task');
  insert.run('unknown-key','unknown-event','unknown',null);
  db.close();
  add('accepted-event');
  add('unknown-event');
  assert.equal(run(5).status,'stale');
  assert.deepEqual(outbox(dir).map(row => [row.requestKey,row.status,row.task]),[
    ['accepted-key','accepted','old-task'],['unknown-key','unknown',null],
  ]);
  // Simulate an operator resolving the old unknown as already delivered.
  worker.operate(dir,'accept',{requestKey:'unknown-key'});
  add('fresh-event');
  assert.equal(run(6).event.id,'fresh-event');
  assert.equal(outbox(dir).find(row => row.eventId === 'fresh-event').createdAtMs,cutoff+6);
});

test('empty subscriptions back off without claiming and host updates resume claims', async () => {
  const host = fakeHost([]);
  const timer = fakeTimer();
  await startConsumer(() => host,'first',cutover,timer.schedule,undefined,timer.cancel);
  await timer.run(5000);
  assert.deepEqual(host.routines,['status','subscriptions']);
  assert.equal(host.methods.includes('claim'),false);
  assert.deepEqual(host.progress.map(record => record.code),['STARTED','NO_SUBSCRIPTION']);
  host.pushSubscriptions([{events:['maitian.interaction']}]);
  await timer.run(5000);
  assert.equal(host.methods.filter(method => method === 'claim').length,1);
  host.pushSubscriptions([]);
  await timer.run(5000);
  assert.equal(host.methods.filter(method => method === 'claim').length,1);
  assert.equal(host.progress.filter(record => record.code === 'NO_SUBSCRIPTION').length,2);
});

test('without subscriptions only an existing unknown reservation is retried', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('reserved');
  add('backlog-first');
  const original = run(5);
  assert.equal(original.event.id,'reserved');
  const host = ledgerHost(dir);
  const send = host.send;
  host.send = message => message.action === 'subscriptions'
    ? Promise.resolve({ok:true,subscriptions:[]}) : send(message);
  host.receipt = event => ({ok:true,accepted:event.id === 'reserved' ? 0 : 1,duplicate:false});
  const timer = fakeTimer();
  await startConsumer(() => host,'first',cutover,timer.schedule,undefined,timer.cancel);
  await timer.run(5000);
  await timer.run(10000);
  add('backlog-second');
  assert.deepEqual(host.published.map(event => event.id),['reserved']);
  assert.equal(host.methods.includes('claim'),false);
  assert.deepEqual(outbox(dir).map(row => [row.eventId,row.requestKey,row.status]),[
    ['reserved',original.requestKey,'not_accepted'],
  ]);
  host.pushSubscriptions([{events:['maitian.interaction']}]);
  await timer.run(5000);
  await timer.run(5000);
  assert.deepEqual(host.published.map(event => event.id),['reserved','backlog-first','backlog-second']);
  host.pushSubscriptions([]);
  await timer.run(5000);
  assert.equal(timer.pending[0].delay,5000);
});

test('a legacy host without subscriptions still claims', async () => {
  const host = fakeHost();
  const send = host.send;
  host.send = async args => args.action === 'subscriptions'
    ? {ok:false,error:'Unknown routine operation'} : send(args);
  const timer = fakeTimer();
  await startConsumer(() => host,'first',cutover,timer.schedule);
  assert.equal(host.methods.filter(method => method === 'claim').length,1);
  assert.equal(host.progress.some(record => record.code === 'NO_SUBSCRIPTION'),false);
});

test('STARTED logs the manifest version before routine requests, including after a delayed host', async () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../integrations/cindy/community/ghost.json',import.meta.url)));
  const start = vm.runInNewContext(main + '\nstartConsumer', {
    setTimeout,clearTimeout,console:{error(){}},
  });
  const timer = fakeTimer();
  let host;
  await start(() => host,'first',cutover,timer.schedule,fastTimeouts);
  host = fakeHost();
  const order = [];
  const {request} = host.node;
  const {send} = host;
  host.node.request = args => {
    order.push(args.method === 'progress' ? {...args.params} : args.method);
    return request(args);
  };
  host.send = args => {
    order.push(args.action);
    return send(args);
  };
  await timer.run(5000);
  for (let i = 0; i < 2; i++) await timer.run(5000);
  assert.deepEqual(order,[
    {code:'STARTED',version:manifest.version},'status','subscriptions','claim',
    {code:'CLAIMED',status:'idle'},'claim','claim',
  ]);
});

test('claim and acknowledgement timeouts safely retry after a late ledger commit', async t => {
  for (const phase of ['claim','accept','finish']) {
    const {dir,add,run} = fixture(t);
    run(0);
    add('event');
    const host = ledgerHost(dir);
    const {request} = host.node;
    let blocked = false;
    host.node.request = async args => {
      const result = await request(args);
      if (!blocked && args.method === phase) {
        blocked = true;
        return neverSettles();
      }
      return result;
    };
    if (phase === 'finish') host.receipt = () => ({ok:true,accepted:0,duplicate:false});
    const timer = fakeTimer();
    await startConsumer(() => host,'first',cutover,timer.schedule,fastTimeouts);
    assert.deepEqual(host.reports,[{
      code:'LEDGER_TIMEOUT',phase,attempt:1,nextRetryMs:5000,permanent:false,
    }]);
    await timer.run(5000);
    assert.deepEqual(host.published.map(event => event.id),['event']);
    assert.equal(outbox(dir)[0].status,phase === 'finish' ? 'not_accepted' : 'accepted');
    assert.equal(host.methods.filter(method => method === 'accept').length,phase === 'accept' ? 2 : phase === 'claim' ? 1 : 0);
  }
});

test('a zero-acceptance outcome still being saved cannot be replayed as a duplicate', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('event');
  const host = ledgerHost(dir);
  const request = host.node.request;
  let blocked = false;
  host.node.request = async args => {
    if (!blocked && args.method === 'finish') {
      blocked = true;
      return neverSettles();
    }
    return request(args);
  };
  host.receipt = () => ({ok:true,accepted:0,duplicate:host.published.length > 1});
  const timer = fakeTimer();
  await startConsumer(() => host,'first',cutover,timer.schedule,fastTimeouts);
  assert.equal(outbox(dir)[0].status,'unknown');
  assert.equal(host.reports.at(-1).code,'LEDGER_TIMEOUT');
  await timer.run(5000);
  await timer.run(5000);
  assert.deepEqual(host.published.map(event => event.id),['event']);
  assert.equal(outbox(dir)[0].status,'not_accepted');
});

test('log timeouts fall back to the page console and do not block startup or retry', async () => {
  const messages = [];
  const start = vm.runInNewContext(main + '\nstartConsumer', {
    setTimeout,clearTimeout,console:{error:(...args) => messages.push(args.join(' '))},
  });
  const host = fakeHost();
  host.node.request = neverSettles;
  const timer = fakeTimer();
  await start(() => host,'first',cutover,timer.schedule,fastTimeouts);
  assert.deepEqual(host.routines,['status','subscriptions']);
  assert.deepEqual(messages,[
    '[maitian-community] LEDGER_TIMEOUT report',
    '[maitian-community] STARTED progress',
    '[maitian-community] LEDGER_TIMEOUT report',
    '[maitian-community] LEDGER_TIMEOUT claim',
  ]);
  assert.equal(timer.pending[0].delay,5000);
});
