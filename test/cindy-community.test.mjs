import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {Worker} from 'node:worker_threads';
import {fileURLToPath} from 'node:url';
import worker from '../integrations/cindy/community/node/worker.cjs';

const main = fs.readFileSync(new URL('../integrations/cindy/community/main.js', import.meta.url),'utf8');
const consume = vm.runInNewContext(main + '\nconsume');
const target = 'bot_1796470231848_1jq943';
const cutoff = Date.UTC(2026,11,1);
const iso = n => new Date(cutoff+n).toISOString();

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
  const run = (now, generation='first') => worker.operate(dir,'claim',{generation},() => cutoff+now);
  return {dir,inbox,ops,add,run};
}

test('disabled package and missing or wrong owner never open ledger or send',async () => {
  const deny = new Proxy({}, {get(){throw Error('unexpected host call');}});
  vm.runInNewContext(main,{cindy:deny,setTimeout(){throw Error('unexpected timer');}});
  assert.equal(await consume(deny,null,null),'disabled');
  for (const owner of [null,{kind:'task',id:target},{kind:'bot',id:'wrong'}]) {
    await assert.rejects(consume({targets:{resolve:async()=>owner,send(){assert.fail();}}},'first','task'),/owner/);
  }
});

test('baseline excludes existing future dates, backfill, missing/late occurrence and ingress; duplicates and restart',async t => {
  const {dir,inbox,add,run} = fixture(t);
  add('pre');
  assert.equal(run(0).status,'baseline');
  add('late',iso(-1)); add('missing',null); add('ingress',iso(1),iso(0)); add('created',iso(1),iso(2),'push',iso(0));
  add('backfill',iso(1),iso(2),'backfill'); add('new');
  let sent;
  const host = {targets:{resolve:async()=>({kind:'bot',id:target}),send:async p=>{
    sent=p; return {accepted:true,taskId:'canonical',delivery:'queue'};
  }},node:{request:async ({method,params})=>({ok:true,result:worker.operate(dir,method,params,() => cutoff+5)})}};
  assert.equal(await consume(host,'first','canonical'),'accepted');
  assert.match(sent.text,/"id":"new"/);
  assert.equal(sent.target.id,target);
  inbox.prepare('DELETE FROM events WHERE id=?').run('new');
  add('padding',null); add('new');
  assert.equal(run(5).status,'idle');
  add('after',iso(5),iso(6));
  assert.equal(run(7,'second').status,'baseline');
  assert.equal(run(8,'second').status,'idle');
});

test('baseline identity survives source rebuild with new rowid and post-cutover times', t => {
  const {inbox,ops,add,run} = fixture(t);
  add('old-id',iso(-3),iso(-1),'push',iso(-2));
  run(0);
  inbox.exec('DELETE FROM events');
  ops.exec('DELETE FROM events');
  add('padding',null);
  add('old-id',iso(1),iso(2));
  add('fresh-id');
  assert.equal(run(4).event?.id,'fresh-id');
});

test('push committed during scan setup survives; future and historical timestamps stay excluded', t => {
  const {dir,inbox,add,run} = fixture(t);
  run(0);
  let now = cutoff + 1;
  const prototype = Object.getPrototypeOf(inbox.prepare('SELECT 1'));
  const all = prototype.all;
  t.mock.method(prototype, 'all', function (...args) {
    if (this.sourceSQL.includes('WHERE rowid>?')) {
      now = cutoff + 3;
      add('future', iso(4), iso(4));
      add('historical', iso(-1), iso(2));
      add('concurrent-push', iso(2), iso(3));
    }
    return all.apply(this, args);
  }, {times:1});
  const result = worker.operate(dir, 'claim', {generation:'first'}, () => now);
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
      parentPort.postMessage(require(d.modulePath).operate(d.dir,'claim',{generation:'first'},() => d.now));`,
      {eval:true,workerData:{dir,modulePath,now:cutoff+5}});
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
    await assert.rejects(consume(host,'first','canonical'));
    assert.equal(await consume(host,'first','canonical'),'unknown');
    assert.equal(sends,1);
  }
});
