const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const target = 'bot_1796470231848_1jq943';
const action = 'notify';
const idHash = id => createHash('sha256').update(id).digest('hex');
function afterCutover(text, cutoff, now) {
  if (typeof text !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?(Z|[+-]\d\d:\d\d)$/.test(text)) return false;
  const value = Date.parse(text);
  return cutoff < value && value <= now;
}

function operate(directory, method, params, clock = Date.now) {
  const config = JSON.parse(fs.readFileSync(path.join(directory, 'sources.json'), 'utf8'));
  if (!path.isAbsolute(config.inbox) || !path.isAbsolute(config.ops)) throw Error('absolute input paths required');
  const ledger = path.join(directory, 'outbox.sqlite');
  if (fs.existsSync(ledger)) {
    const st = fs.lstatSync(ledger);
    if (!st.isFile() || st.nlink !== 1) throw Error('invalid ledger');
    for (const file of [config.inbox, config.ops]) {
      const source = fs.statSync(file);
      if (source.dev === st.dev && source.ino === st.ino) throw Error('ledger aliases source');
    }
  }
  const state = new DatabaseSync(ledger);
  let inbox, ops;
  try {
    state.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS epochs(generation TEXT PRIMARY KEY, cutoff INTEGER, cursor INTEGER);
      CREATE TABLE IF NOT EXISTS excluded_events(id_hash TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS outbox(requestKey TEXT PRIMARY KEY, eventId TEXT, target TEXT, action TEXT,
        status TEXT NOT NULL, task TEXT, UNIQUE(target,eventId,action));`);
    let result;
    if (method === 'accept') {
      if (state.prepare("UPDATE outbox SET status='accepted',task=? WHERE requestKey=? AND status='unknown'")
          .run(params.task, params.requestKey).changes !== 1) throw Error('invalid receipt');
      result = {status:'accepted'};
    } else if (method === 'claim') {
      inbox = new DatabaseSync(config.inbox, {readOnly:true});
      ops = new DatabaseSync(config.ops, {readOnly:true});
      const {generation} = params;
      if (typeof generation !== 'string' || !generation.length) throw Error('missing activation');
      const epoch = state.prepare('SELECT * FROM epochs ORDER BY rowid DESC LIMIT 1').get();
      if (!epoch || generation !== epoch.generation) {
        inbox.exec('BEGIN');
        const {cursor} = inbox.prepare('SELECT COALESCE(MAX(rowid),0) cursor FROM events').get();
        const cutoff = clock();
        const exclude = state.prepare('INSERT OR IGNORE INTO excluded_events VALUES(?)');
        for (const {id} of inbox.prepare('SELECT id FROM events').iterate()) exclude.run(idHash(id));
        inbox.exec('COMMIT');
        state.prepare('INSERT INTO epochs VALUES(?,?,?)').run(generation, cutoff, cursor);
        result = {status:'baseline'};
      } else if (state.prepare("SELECT 1 FROM outbox WHERE status='unknown' LIMIT 1").get()) {
        result = {status:'unknown'};
      } else {
        result = {status:'idle'};
        const rows = inbox.prepare('SELECT rowid,id,type,platform,source,createdAt,receivedAt FROM events WHERE rowid>? ORDER BY rowid LIMIT 100').all(epoch.cursor);
        // All visible inbox arrivals precede this observation, including pushes during lock acquisition.
        const now = clock();
        const excluded = state.prepare('SELECT 1 FROM excluded_events WHERE id_hash=?');
        const lookup = ops.prepare('SELECT type,platformCode,occurredAt FROM events WHERE id=?');
        const advance = state.prepare('UPDATE epochs SET cursor=? WHERE generation=?');
        for (const row of rows) {
          advance.run(row.rowid, generation);
          if (row.source !== 'push' || !['comment.created','dm.received'].includes(row.type)) continue;
          if (excluded.get(idHash(row.id))) continue;
          const original = lookup.get(row.id);
          if (original?.type !== row.type || original.platformCode !== row.platform ||
              ![row.createdAt,row.receivedAt,original.occurredAt].every(t => afterCutover(t, epoch.cutoff, now))) continue;
          const key = createHash('sha256').update(JSON.stringify([target,row.id,action])).digest('hex');
          const insert = state.prepare("INSERT OR IGNORE INTO outbox VALUES(?,?,?,?,'unknown',NULL)");
          if (!insert.run(key,row.id,target,action).changes) continue;
          result = {requestKey:key,event:{id:row.id,type:row.type,platform:row.platform,
            occurredAt:original.occurredAt,receivedAt:row.receivedAt}};
          break;
        }
      }
    } else throw Error('unknown operation');
    state.exec('COMMIT');
    return result;
  } finally {
    ops?.close();
    inbox?.close();
    state.close(); // Rolls back any incomplete claim or acknowledgement.
  }
}

module.exports = {operate};
if (require.main === module) {
  const directory = path.join(os.homedir(), '.config', 'maitian-community');
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    let id = null, response;
    try {
      const request = JSON.parse(line);
      id = request.id;
      response = {result:operate(directory, request.method, request.params)};
    } catch {
      response = {error:{code:-32000,message:'community consumer operation failed'}};
    }
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...response}) + '\n');
  });
}
