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
const target = 'bot_1796470231848_1jq943';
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
  inbox.exec('CREATE TABLE events(id TEXT PRIMARY KEY,type,platform,source,createdAt,receivedAt)');
  ops.exec('CREATE TABLE events(id TEXT PRIMARY KEY,type,platformCode,occurredAt)');
  t.after(() => {inbox.close(); ops.close(); fs.rmSync(dir,{recursive:true,force:true});});
  function add(id, occurred=iso(1), received=iso(2), kind='push', created=iso(2)) {
    inbox.prepare("INSERT INTO events VALUES(?,'comment.created','Bili',?,?,?)").run(id,kind,created,received);
    ops.prepare("INSERT OR IGNORE INTO events VALUES(?,'comment.created','Bili',?)").run(id,occurred);
  }
  const run = (now, generation='first') => worker.operate(dir,'claim',{generation,cutover},() => cutoff+now);
  return {dir,inbox,ops,add,run};
}

test('disabled package and missing or wrong owner never open ledger or send',async () => {
  const deny = new Proxy({}, {get(){throw Error('unexpected host call');}});
  vm.runInNewContext(main,{cindy:deny,setTimeout(){throw Error('unexpected timer');}});
  assert.equal(await consume(deny,null,null),'disabled');
  for (const owner of [null,{kind:'task',id:target},{kind:'bot',id:'wrong'}]) {
    await assert.rejects(consume({targets:{resolve:async()=>owner,send(){assert.fail();}},
      node:{request(){assert.fail();}}},'first','task',cutover),/OWNER_MISMATCH/);
  }
});

test('baseline excludes pre-cutover input, backfill, malformed/early occurrence and ingress; duplicates and restart',async t => {
  const {dir,inbox,add,run} = fixture(t);
  add('pre',iso(-1),iso(0));
  assert.equal(run(0).status,'baseline');
  add('late',iso(-1)); add('malformed','invalid'); add('ingress',iso(1),iso(0)); add('created',iso(1),iso(2),'push',iso(0));
  add('backfill',iso(1),iso(2),'backfill'); add('new');
  let sent;
  const host = {targets:{resolve:async()=>({kind:'bot',id:target}),send:async p=>{
    sent=p; return {accepted:true,taskId:'canonical',delivery:'queue'};
  }},node:{request:async ({method,params})=>({ok:true,result:worker.operate(dir,method,params,() => cutoff+5)})}};
  assert.equal(await consume(host,'first','canonical',cutover),'accepted');
  assert.match(sent.text,/"id":"new"/);
  assert.equal(sent.target.id,target);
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
  worker.operate(dir, 'accept', {requestKey:result.requestKey,task:'canonical'});
  assert.equal(run(10).status, 'idle');
});

test('competing processes reserve once; crash or missing ACK remains unknown after restart', async t => {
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
  assert.equal(results.filter(r=>r.requestKey).length,1);
  assert.equal(results.filter(r=>r.status==='unknown').length,1);
  assert.equal(run(6).status,'unknown');
});

test('unverified and lost host receipts leave a durable hold', async t => {
  for (const failure of ['lost','wrong-task']) {
    const {dir,add,run} = fixture(t);
    run(0); add('event');
    let sends=0;
    const host={targets:{resolve:async()=>({kind:'bot',id:target}),send:async()=>{
      sends++; if(failure==='lost') throw Error('lost');
      return {accepted:true,taskId:'unrelated',delivery:'queue'};
    }},node:{request:async({method,params})=>({ok:true,result:worker.operate(dir,method,params,() => cutoff+5)})}};
    await assert.rejects(consume(host,'first','canonical',cutover));
    assert.equal(await consume(host,'first','canonical',cutover),'unknown');
    assert.equal(sends,1);
  }
});

function fakeHost() {
  const reports = [];
  return {
    reports,
    targets: {
      resolve: async () => ({kind: 'bot', id: target}),
      send: async () => ({accepted: true, taskId: 'canonical', delivery: 'queue'}),
    },
    node: {request: async ({method, params}) => {
      if (method === 'report') reports.push({...params});
      return {ok: true, result: {status: 'idle'}};
    }},
  };
}

function fakeTimer() {
  const pending = [];
  return {
    pending,
    schedule: (tick, delay) => pending.push({tick, delay}),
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
  const resolve = host.targets.resolve;
  host.targets.resolve = async () => { throw Error('private diagnostic text'); };
  await startConsumer(() => host, 'first', 'canonical', cutover, timer.schedule);
  const delays = [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000];
  for (const delay of delays.slice(0, -1)) await timer.run(delay);
  assert.deepEqual(host.reports, delays.map((nextRetryMs, index) => ({
    code: 'RESOLVE_FAILED', phase: 'resolve', attempt: index + 1, nextRetryMs, permanent: false,
  })));
  host.targets.resolve = resolve;
  await timer.run(300000);
  host.targets.resolve = async () => { throw Error('private diagnostic text'); };
  await timer.run(5000);
  assert.equal(host.reports.at(-1).attempt, 1);
  assert.equal(timer.pending[0].delay, 5000);
});

test('owner, acceptance, previous delivery and ledger validation errors stop the timer', async () => {
  const cases = [
    ['OWNER_MISMATCH', 'resolve', host => { host.targets.resolve = async () => ({kind:'task',id:'other'}); }],
    ['ACCEPTANCE_UNVERIFIED', 'send', host => {
      const request = host.node.request;
      host.node.request = async args => args.method === 'claim'
        ? {ok:true,result:{requestKey:'key',event:{}}} : request(args);
      host.targets.send = async () => ({accepted:true,delivery:'queue',taskId:'other'});
    }],
    ['PREVIOUS_DELIVERY_UNKNOWN', 'claim', host => {
      const request = host.node.request;
      host.node.request = async args => args.method === 'claim'
        ? {ok:true,result:{status:'unknown'}} : request(args);
    }],
    ...['LEDGER_INVALID', 'CUTOVER_INVALID', 'CUTOVER_MISMATCH'].map(code => [code, 'claim', host => {
      const request = host.node.request;
      host.node.request = async args => args.method === 'claim'
        ? {ok:false,errorCode:'PROTOCOL_ERROR',data:{code}} : request(args);
    }]),
  ];
  for (const [code, phase, configure] of cases) {
    const host = fakeHost();
    configure(host);
    const timer = fakeTimer();
    await startConsumer(() => host, 'first', 'canonical', cutover, timer.schedule);
    assert.deepEqual(host.reports, [{code, phase, attempt:1, nextRetryMs:null, permanent:true}]);
    assert.deepEqual(timer.pending, []);
  }
});

test('send rejection retries claim and then stops at the durable unknown without sending twice', async t => {
  const {dir, add, run} = fixture(t);
  run(0);
  add('event');
  const host = fakeHost();
  const {request} = host.node;
  host.node.request = async args => args.method === 'report' ? request(args) :
    {ok:true,result:worker.operate(dir,args.method,args.params,() => cutoff+5)};
  let sends = 0;
  host.targets.send = async () => { sends++; throw Error('private transport error'); };
  const timer = fakeTimer();
  await startConsumer(() => host, 'first', 'canonical', cutover, timer.schedule);
  await timer.run(5000);
  assert.deepEqual(host.reports, [
    {code:'SEND_FAILED',phase:'send',attempt:1,nextRetryMs:5000,permanent:false},
    {code:'PREVIOUS_DELIVERY_UNKNOWN',phase:'claim',attempt:2,nextRetryMs:null,permanent:true},
  ]);
  assert.equal(sends, 1);
  assert.deepEqual(timer.pending, []);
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
  await start(() => host, 'first', 'canonical', cutover, timer.schedule);
  assert.deepEqual(messages, ['[maitian-community] STARTED progress',
    '[maitian-community] RESOLVED progress', '[maitian-community] LEDGER_UNAVAILABLE claim']);
  assert.equal(timer.pending[0].delay, 5000);
});

test('report RPC rejects extra fields and arbitrary strings and never opens the ledger', t => {
  const {dir} = fixture(t);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const safe = {code:'RESOLVE_FAILED',phase:'resolve',attempt:1,nextRetryMs:5000,permanent:false};
  const rpc = (method, params) => worker.handleRequest(dir, JSON.stringify({id:1,method,params}));
  assert.deepEqual(rpc('report',safe).result,{status:'reported'});
  assert.equal(stderr.mock.calls[0].arguments[0], '[maitian-community] ' + JSON.stringify(safe) + '\n');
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
  worker.operate(dir,'accept',{requestKey:claim.requestKey,task:'canonical'});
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

test('denied, revoked or explicitly nonretryable target errors stop resolve and send', async () => {
  for (const phase of ['resolve', 'send']) {
    for (const [fields, code] of [
      [{code:'PERMISSION_DENIED'}, 'PERMISSION_DENIED'],
      [{code:'PERMISSION_REVOKED'}, 'PERMISSION_DENIED'],
      [{retryable:false}, 'TARGET_REQUEST_REJECTED'],
    ]) {
      if (phase === 'send' && fields.retryable === false) continue;
      const host = fakeHost();
      const timer = fakeTimer();
      const resolve = host.targets.resolve;
      let resolves = 0;
      let sends = 0;
      const rejectTarget = () => { throw Object.assign(Error('private diagnostic'), fields); };
      host.targets.resolve = async args => {
        resolves++;
        return phase === 'resolve' ? rejectTarget() : resolve(args);
      };
      host.targets.send = async () => { sends++; rejectTarget(); };
      const request = host.node.request;
      host.node.request = async args => args.method === 'claim'
        ? {ok:true,result:{requestKey:'key',event:{}}} : request(args);
      await startConsumer(() => host, 'first', 'canonical', cutover, timer.schedule);
      assert.deepEqual(host.reports, [{code, phase, attempt:1, nextRetryMs:null, permanent:true}]);
      assert.deepEqual(timer.pending, []);
      assert.equal(resolves, 1);
      assert.equal(sends, phase === 'send' ? 1 : 0);
    }
  }
});

test('staging validates the calendar and replaces only the three release constants', t => {
  const {dir} = fixture(t);
  const script = fileURLToPath(new URL('../scripts/stage-community-consumer.mjs', import.meta.url));
  const destination = path.join(dir,'staged');
  const run = cutover => spawnSync(process.execPath,[script,destination,'fake_session',cutover],{encoding:'utf8'});
  for (const text of [...invalidCutovers,'2999-01-01T00:00:00Z']) {
    assert.equal(run(text).status,1,text);
    assert.equal(fs.existsSync(destination),false,text);
  }
  const leapDay = '2024-02-29T09:10:11.1+08:00';
  const result = run(leapDay);
  assert.equal(result.status,0,result.stderr);
  const staged = fs.readFileSync(path.join(destination,'main.js'),'utf8');
  assert.match(staged,/^const activation = "[0-9a-f-]{36}";$/m);
  assert.ok(staged.includes('const session = "fake_session";'));
  assert.ok(staged.includes(`const cutover = "${leapDay}";`));
  assert.equal(staged.replace(/^const activation = .+;$/m,'const activation = null;')
    .replace('const session = "fake_session";','const session = null;')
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
  worker.operate(dir,'accept',{requestKey:claim.requestKey,task:'canonical'});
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

test('mismatched and duplicate accept keys permanently stop scheduling', async t => {
  const stderr = t.mock.method(process.stderr,'write',() => true);
  for (const kind of ['mismatched','duplicate']) {
    const {dir,add,run} = fixture(t);
    run(0);
    add('event');
    const host = fakeHost();
    const timer = fakeTimer();
    const report = host.node.request;
    host.node.request = async ({method,params}) => {
      if (method === 'report' || method === 'progress') return report({method,params});
      if (method === 'accept' && kind === 'duplicate') worker.operate(dir,method,params);
      if (method === 'accept' && kind === 'mismatched') params = {...params,requestKey:'other'};
      const reply = worker.handleRequest(dir,JSON.stringify({id:1,method,params}));
      return reply.error
        ? {ok:false,errorCode:'PROTOCOL_ERROR',data:reply.error.data}
        : {ok:true,result:reply.result};
    };
    const resolveRequest = host.node.request;
    host.node.request = async args => args.method === 'claim'
      ? {ok:true,result:run(5)} : resolveRequest(args);
    await startConsumer(() => host,'first','canonical',cutover,timer.schedule);
    assert.deepEqual(host.reports, [{code:'LEDGER_INVALID',phase:'accept',attempt:1,nextRetryMs:null,permanent:true}]);
    assert.deepEqual(timer.pending,[]);
    assert.equal(run(6).status,kind === 'duplicate' ? 'idle' : 'unknown');
  }
  assert.deepEqual(stderr.mock.calls.map(call => call.arguments[0]),
    Array(2).fill('[maitian-community] {"code":"LEDGER_INVALID","phase":"accept"}\n'));
});

test('only confirmed non-delivery releases a reservation and TASK_BUSY retries the same key once', async t => {
  for (const [error, released, retry] of [
    [{code:'TASK_BUSY'}, true, true],
    [{code:'DELIVERY_REJECTED'}, true, false],
    [{code:'DELIVERY_UNCERTAIN'}, false, false],
    [{code:'UNKNOWN_ERROR',retryable:false}, false, false],
    [{}, false, false],
  ]) {
    const {dir,add,run} = fixture(t);
    run(0);
    add('event');
    const host = fakeHost();
    const request = host.node.request;
    const releases = [];
    host.node.request = async args => {
      if (args.method === 'report' || args.method === 'progress') return request(args);
      if (args.method === 'release') releases.push({...args.params});
      return {ok:true,result:worker.operate(dir,args.method,args.params,() => cutoff+5)};
    };
    const keys = [];
    let accepted = 0;
    host.targets.send = async ({requestKey}) => {
      keys.push(requestKey);
      if (keys.length === 1) throw Object.assign(Error('private send error'),error);
      accepted++;
      return {accepted:true,taskId:'canonical',delivery:'queue'};
    };
    const timer = fakeTimer();
    await startConsumer(() => host,'first','canonical',cutover,timer.schedule);
    assert.deepEqual(releases,released ? [{requestKey:keys[0],code:error.code}] : []);
    if (retry) {
      assert.equal(host.reports[0].code,'SEND_FAILED');
      await timer.run(5000);
      await timer.run(5000);
      assert.deepEqual(keys,[keys[0],keys[0]]);
      assert.equal(accepted,1);
    } else if (released) {
      assert.deepEqual(host.reports.map(r => [r.code,r.permanent]),[['TARGET_REQUEST_REJECTED',true]]);
      assert.deepEqual(timer.pending,[]);
    } else {
      await timer.run(5000);
      assert.equal(keys.length,1);
      assert.deepEqual(host.reports.map(r => [r.code,r.permanent]),
        [['SEND_FAILED',false],['PREVIOUS_DELIVERY_UNKNOWN',true]]);
      assert.deepEqual(timer.pending,[]);
    }
  }
});

test('release rejects ambiguous codes and mismatched or accepted keys', t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('event');
  const claim = run(5);
  const release = (requestKey,code) => worker.operate(dir,'release',{requestKey,code});
  assert.throws(() => release(claim.requestKey,'PERMISSION_DENIED'),/LEDGER_INVALID/);
  assert.throws(() => release('wrong','TASK_BUSY'),/LEDGER_INVALID/);
  assert.equal(run(6).status,'unknown');
  worker.operate(dir,'accept',{requestKey:claim.requestKey,task:'canonical'});
  assert.throws(() => release(claim.requestKey,'TASK_BUSY'),/LEDGER_INVALID/);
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
  await startConsumer(() => host,'first','canonical',cutover,timer.schedule);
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

const fastTimeouts = {resolve: 5, send: 5, ledger: 5, report: 5};
const neverSettles = () => new Promise(() => {});

test('resolve and claim timeouts retry with increasing delays', async () => {
  for (const phase of ['resolve', 'claim']) {
    const host = fakeHost();
    const request = host.node.request;
    const timer = fakeTimer();
    let claims = 0;
    host.node.request = args => {
      if (args.method !== 'claim') return request(args);
      claims++;
      return neverSettles();
    };
    if (phase === 'resolve') host.targets.resolve = neverSettles;
    host.targets.send = () => assert.fail('unexpected send');
    await startConsumer(() => host, 'first', 'canonical', cutover, timer.schedule, fastTimeouts);
    await timer.run(5000);
    const code = phase === 'resolve' ? 'RESOLVE_TIMEOUT' : 'LEDGER_TIMEOUT';
    assert.deepEqual(host.reports, [5000, 10000].map((nextRetryMs, index) => ({
      code, phase, attempt: index + 1, nextRetryMs, permanent: false,
    })));
    assert.equal(claims, phase === 'claim' ? 2 : 0);
    assert.equal(timer.pending[0].delay, 10000);
  }
});

test('send, accept and release timeouts preserve an unknown reservation and never send it twice', async t => {
  for (const phase of ['send', 'accept', 'release']) {
    const {dir,add,run} = fixture(t);
    run(0);
    add('event');
    const host = fakeHost();
    const timer = fakeTimer();
    const request = host.node.request;
    const ledgerCalls = [];
    let sends = 0;
    host.node.request = async args => {
      const {method, params} = args;
      if (method === 'report' || method === 'progress') return request(args);
      ledgerCalls.push(method);
      if (method === phase) return neverSettles();
      return {ok:true,result:worker.operate(dir,method,params,() => cutoff+5)};
    };
    const send = host.targets.send;
    host.targets.send = async args => {
      sends++;
      if (phase === 'send') return neverSettles();
      if (phase === 'release') throw Object.assign(Error('private'),{code:'TASK_BUSY'});
      return send(args);
    };
    await startConsumer(() => host,'first','canonical',cutover,timer.schedule,fastTimeouts);
    assert.equal(run(6).status,'unknown');
    await timer.run(5000);
    assert.deepEqual(host.reports, [
      {code:phase === 'send' ? 'SEND_TIMEOUT' : 'LEDGER_TIMEOUT',phase,attempt:1,nextRetryMs:5000,permanent:false},
      {code:'PREVIOUS_DELIVERY_UNKNOWN',phase:'claim',attempt:2,nextRetryMs:null,permanent:true},
    ]);
    assert.deepEqual(ledgerCalls,phase === 'send' ? ['claim','claim'] : ['claim',phase,'claim']);
    assert.equal(sends,1);
    assert.deepEqual(timer.pending,[]);
  }
});

test('log timeouts fall back to the page console and do not block startup or retry', async () => {
  const messages = [];
  const start = vm.runInNewContext(main + '\nstartConsumer', {
    setTimeout, clearTimeout,
    console: {error: (...args) => messages.push(args.join(' '))},
  });
  const host = fakeHost();
  const order = [];
  host.node.request = ({method}) => {
    order.push(method);
    return neverSettles();
  };
  host.targets.resolve = () => {
    order.push('resolve');
    return neverSettles();
  };
  const timer = fakeTimer();
  await start(() => host,'first','canonical',cutover,timer.schedule,fastTimeouts);
  assert.deepEqual(order,['progress','resolve','report']);
  assert.deepEqual(messages,[
    '[maitian-community] LEDGER_TIMEOUT report',
    '[maitian-community] STARTED progress',
    '[maitian-community] LEDGER_TIMEOUT report',
    '[maitian-community] RESOLVE_TIMEOUT resolve',
  ]);
  assert.equal(timer.pending[0].delay,5000);
});

test('progress starts before resolve and suppresses repeated idle claims', async () => {
  const host = fakeHost();
  const timer = fakeTimer();
  const order = [];
  const claims = [{status:'baseline'}, {status:'idle'}, {status:'idle'},
    {requestKey:'private-key',event:{id:'private-event'}}, {status:'idle'}, {status:'idle'}];
  const resolve = host.targets.resolve;
  const send = host.targets.send;
  host.targets.resolve = async args => {
    order.push('resolve');
    return resolve(args);
  };
  host.targets.send = async args => {
    order.push('send');
    return send(args);
  };
  let claimFails = false;
  host.node.request = async ({method,params}) => {
    if (method === 'progress') order.push({...params});
    else order.push(method);
    if (method === 'claim' && claimFails) return {ok:false};
    return {ok:true,result:method === 'claim' ? claims.shift() : {status:'ok'}};
  };
  await startConsumer(() => host,'first','canonical',cutover,timer.schedule,fastTimeouts);
  for (let i = 0; i < 5; i++) await timer.run(5000);
  const resolved = {code:'RESOLVED'};
  const idle = {code:'CLAIMED',status:'idle'};
  assert.deepEqual(order,[
    {code:'STARTED',version:'0.1.2'}, 'resolve', resolved, 'claim', {code:'CLAIMED',status:'baseline'},
    'resolve', 'claim', idle,
    'resolve', 'claim',
    'resolve', 'claim', {code:'CLAIMED',status:'selected'},
    'send', {code:'SENT'}, 'accept', {code:'ACCEPTED'},
    'resolve', 'claim', idle,
    'resolve', 'claim',
  ]);
  order.length = 0;
  host.targets.resolve = () => { throw Error('temporary failure'); };
  await timer.run(5000);
  host.targets.resolve = resolve;
  claims.push({status:'idle'}, {status:'idle'});
  await timer.run(5000);
  await timer.run(5000);
  assert.deepEqual(order,['report', resolved, 'claim', idle, 'claim']);
  order.length = 0;
  claimFails = true;
  await timer.run(5000);
  claimFails = false;
  claims.push({status:'idle'}, {status:'idle'});
  await timer.run(5000);
  await timer.run(5000);
  assert.deepEqual(order,['claim', 'report', resolved, 'claim', idle, 'claim']);
});

test('progress RPC accepts only whitelisted fields and never opens the ledger', t => {
  const {dir} = fixture(t);
  const stderr = t.mock.method(process.stderr,'write',() => true);
  const rpc = params => worker.handleRequest(dir,JSON.stringify({id:1,method:'progress',params}));
  for (const params of [
    {code:'STARTED',version:'10.20.300'}, {code:'RESOLVED'}, {code:'SENT'}, {code:'ACCEPTED'},
    ...['baseline','idle','selected'].map(status => ({code:'CLAIMED',status})),
  ]) {
    assert.deepEqual(rpc(params).result,{status:'reported'});
    assert.equal(stderr.mock.calls.at(-1).arguments[0],'[maitian-community] '+JSON.stringify(params)+'\n');
  }
  for (const params of [
    {code:'STARTED',version:'private'}, {code:'STARTED',version:'0000000000000000000.1.2'},
    {code:'CLAIMED',status:'unknown'},
    {code:'SENT',requestKey:'private'}, {code:'private'}, {code:'STARTED'},
  ]) assert.equal(rpc(params).error.data.code,'INVALID_REPORT');
  assert.equal(fs.existsSync(path.join(dir,'outbox.sqlite')),false);
});

test('a committed release with a late reply stops rejected delivery and retries busy delivery with the original key', async t => {
  for (const rejection of ['DELIVERY_REJECTED', 'TASK_BUSY']) {
    const {dir,add,run} = fixture(t);
    run(0);
    add('event');
    const host = fakeHost();
    const timer = fakeTimer();
    const request = host.node.request;
    const reply = Promise.withResolvers();
    const keys = [];
    let released;
    host.node.request = async args => {
      const {method, params} = args;
      if (method === 'report' || method === 'progress') return request(args);
      const result = worker.operate(dir,method,params,() => cutoff+5);
      if (method === 'release') {
        released = result;
        await reply.promise;
      }
      return {ok:true,result};
    };
    const send = host.targets.send;
    host.targets.send = async args => {
      keys.push(args.requestKey);
      if (keys.length === 1) throw Object.assign(Error('private'),{code:rejection});
      return send(args);
    };
    await startConsumer(() => host,'first','canonical',cutover,timer.schedule,fastTimeouts);
    assert.equal(released?.status,'released');
    const permanent = rejection === 'DELIVERY_REJECTED';
    assert.deepEqual(host.reports,[{
      code:'LEDGER_TIMEOUT',phase:'release',attempt:1,nextRetryMs:permanent ? null : 5000,permanent,
    }]);
    reply.resolve();
    if (permanent) {
      assert.deepEqual(timer.pending,[]);
      assert.equal(keys.length,1);
    } else {
      await timer.run(5000);
      assert.deepEqual(keys,[keys[0],keys[0]]);
      assert.equal(run(6).status,'idle');
    }
  }
});

test('STARTED reports the manifest version when the host appears after the first tick', async () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../integrations/cindy/community/ghost.json',import.meta.url)));
  const start = vm.runInNewContext(main + '\nstartConsumer', {
    setTimeout, clearTimeout, console:{error(){}},
  });
  let host;
  const timer = fakeTimer();
  await start(() => host,'first','canonical',cutover,timer.schedule,fastTimeouts);
  host = fakeHost();
  const order = [];
  const resolve = host.targets.resolve;
  const request = host.node.request;
  host.targets.resolve = args => {
    order.push('resolve');
    return resolve(args);
  };
  host.node.request = args => {
    if (args.method === 'progress') order.push({...args.params});
    return request(args);
  };
  await timer.run(5000);
  assert.deepEqual(order,[
    {code:'STARTED',version:manifest.version}, 'resolve', {code:'RESOLVED'}, {code:'CLAIMED',status:'idle'},
  ]);
});

test('a claim that commits before timing out remains unknown and never reaches send', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('event');
  const host = fakeHost();
  const timer = fakeTimer();
  const request = host.node.request;
  const reply = Promise.withResolvers();
  let reservation;
  let sends = 0;
  host.targets.send = () => { sends++; };
  host.node.request = async args => {
    if (args.method !== 'claim') return request(args);
    const result = worker.operate(dir,args.method,args.params,() => cutoff+5);
    if (result.requestKey) {
      reservation = result.requestKey;
      await reply.promise;
    }
    return {ok:true,result};
  };
  await startConsumer(() => host,'first','canonical',cutover,timer.schedule,fastTimeouts);
  assert.ok(reservation);
  assert.equal(run(5).status,'unknown');
  await timer.run(5000);
  reply.resolve();
  assert.deepEqual(host.reports,[
    {code:'LEDGER_TIMEOUT',phase:'claim',attempt:1,nextRetryMs:5000,permanent:false},
    {code:'PREVIOUS_DELIVERY_UNKNOWN',phase:'claim',attempt:2,nextRetryMs:null,permanent:true},
  ]);
  assert.equal(sends,0);
  assert.deepEqual(timer.pending,[]);
});

test('a late successful send leaves the reservation unknown and never sends the key twice', async t => {
  const {dir,add,run} = fixture(t);
  run(0);
  add('event');
  const host = fakeHost();
  const timer = fakeTimer();
  const request = host.node.request;
  const reply = Promise.withResolvers();
  const keys = [];
  const ledgerCalls = [];
  host.targets.send = args => {
    keys.push(args.requestKey);
    return reply.promise;
  };
  host.node.request = async args => {
    if (args.method === 'report' || args.method === 'progress') return request(args);
    ledgerCalls.push(args.method);
    return {ok:true,result:worker.operate(dir,args.method,args.params,() => cutoff+5)};
  };
  await startConsumer(() => host,'first','canonical',cutover,timer.schedule,fastTimeouts);
  assert.deepEqual(host.reports.map(r => r.code),['SEND_TIMEOUT']);
  reply.resolve({accepted:true,taskId:'canonical',delivery:'queue'});
  await timer.run(5000);
  assert.deepEqual(host.reports.map(r => r.code),['SEND_TIMEOUT','PREVIOUS_DELIVERY_UNKNOWN']);
  assert.equal(host.reports.at(-1).permanent,true);
  assert.deepEqual(ledgerCalls,['claim','claim']);
  assert.equal(keys.length,1);
  assert.equal(run(5).status,'unknown');
  assert.deepEqual(timer.pending,[]);
});
