const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {parseCutover, timestampFormat} = require('./cutover.cjs');

const target = 'routine:maitian.interaction';
const action = 'notify';
const eventWaitMs = 10 * 60 * 1000;
const reservationMaxAgeMs = 20 * 60 * 60 * 1000;
const idHash = id => createHash('sha256').update(id).digest('hex');
const timestamp = text => typeof text === 'string' && timestampFormat.test(text) ? Date.parse(text) : NaN;
const deliveryEvidence = new Map([
  ['not_accepted', 1], ['duplicate_unconfirmed', 2], ['accepted', 3]
]);
class WorkerError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const reportPhases = new Map([
  ['MISSING_CAPABILITY', ['startup']],
  ['PUBLISH_TIMEOUT', ['publish']],
  ['STATUS_TIMEOUT', ['status']],
  ['SUBSCRIPTIONS_TIMEOUT', ['subscriptions']],
  ['PUBLISH_FAILED', ['publish']],
  ['LEDGER_TIMEOUT', ['claim', 'pending', 'accept', 'finish']],
  ['LEDGER_UNAVAILABLE', ['claim', 'pending', 'accept', 'finish']],
  ['LEDGER_INVALID', ['claim', 'pending', 'accept', 'finish']],
  ['CUTOVER_INVALID', ['claim', 'pending']],
  ['CUTOVER_MISMATCH', ['claim', 'pending']],
  ['GENERATION_REUSED', ['claim', 'pending']],
  ['PREVIOUS_DELIVERY_STALE', ['claim', 'pending']],
  ['EVENT_SKIPPED', ['claim']],
  ['UNEXPECTED_FAILURE', ['tick']],
]);

function log(fields) {
  process.stderr.write('[maitian-community] ' + JSON.stringify(fields) + '\n');
}

function report(params) {
  const fields = ['code', 'phase', 'attempt', 'nextRetryMs', 'permanent'];
  if (!params || typeof params !== 'object' || Object.keys(params).length !== fields.length ||
      !fields.every(field => Object.hasOwn(params, field))) {
    throw new WorkerError('INVALID_REPORT');
  }
  const {code, phase, attempt, nextRetryMs, permanent} = params;
  if (!reportPhases.get(code)?.includes(phase) || !Number.isSafeInteger(attempt) || attempt < 1 ||
      typeof permanent !== 'boolean' ||
      (permanent ? nextRetryMs !== null : !Number.isInteger(nextRetryMs) || nextRetryMs < 5000 || nextRetryMs > 300000)) {
    throw new WorkerError('INVALID_REPORT');
  }
  log({code, phase, attempt, nextRetryMs, permanent});
  return {status: 'reported'};
}

// Progress requests are accepted without opening the data sources or ledger.
function progress(params) {
  const {code, version, status} = params ?? {};
  const fieldCount = Object.keys(params ?? {}).length;
  if (code === 'STARTED' && typeof version === 'string' && version.length <= 20 &&
      /^\d+\.\d+\.\d+$/.test(version) && fieldCount === 2) {
    log({code, version});
  } else if (code === 'CLAIMED' && ['baseline', 'idle', 'selected'].includes(status) && fieldCount === 2) {
    log({code, status});
  } else if (['NO_SUBSCRIPTION', 'LOOKUP_ID_TOO_LONG', 'NOT_ACCEPTED', 'DUPLICATE_UNCONFIRMED',
    'EVENT_ID_TOO_LONG', 'OUTCOME_UPGRADED', 'PUBLISHED', 'ACCEPTED'].includes(code) && fieldCount === 1) {
    log({code});
  } else {
    throw new WorkerError('INVALID_REPORT');
  }
  return {status: 'reported'};
}

function operate(directory, method, params, clock = Date.now) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(path.join(directory, 'sources.json'), 'utf8'));
    if (!path.isAbsolute(config.inbox) || !path.isAbsolute(config.ops)) throw new WorkerError('SOURCES_UNAVAILABLE');
  } catch {
    throw new WorkerError('SOURCES_UNAVAILABLE');
  }
  const ledger = path.join(directory, 'outbox.sqlite');
  if (fs.existsSync(ledger)) {
    const st = fs.lstatSync(ledger);
    if (!st.isFile() || st.nlink !== 1) throw new WorkerError('LEDGER_INVALID');
    for (const file of [config.inbox, config.ops]) {
      let source;
      try {
        source = fs.statSync(file);
      } catch {
        throw new WorkerError('SOURCES_UNAVAILABLE');
      }
      if (source.dev === st.dev && source.ino === st.ino) throw new WorkerError('LEDGER_INVALID');
    }
  }
  const state = new DatabaseSync(ledger);
  let inbox, ops;
  try {
    state.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS epochs(generation TEXT PRIMARY KEY, cutoff INTEGER, cursor INTEGER);
      CREATE TABLE IF NOT EXISTS excluded_events(id_hash TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS outbox(requestKey TEXT PRIMARY KEY, eventId TEXT, target TEXT, action TEXT,
        status TEXT NOT NULL, task TEXT, createdAtMs INTEGER, UNIQUE(target,eventId,action));`);
    if (!state.prepare("SELECT 1 FROM pragma_table_info('outbox') WHERE name='createdAtMs'").get()) {
      // Legacy unknown entries cannot establish a safe deduplication deadline.
      state.exec('ALTER TABLE outbox ADD COLUMN createdAtMs INTEGER');
    }
    let result;
    let skipped = 0;
    if (method === 'accept' || method === 'finish') {
      const status = method === 'accept' ? 'accepted' : params?.status;
      if ((method === 'finish' && !['not_accepted', 'duplicate_unconfirmed', 'unpublishable'].includes(status)) ||
          typeof params?.requestKey !== 'string') throw new WorkerError('LEDGER_INVALID');
      const {requestKey, eventId} = params;
      const current = state.prepare('SELECT status,eventId FROM outbox WHERE requestKey=?').get(requestKey);
      if (!current || (eventId !== undefined && current.eventId !== eventId)) throw new WorkerError('LEDGER_INVALID');

      if (current.status === status) {
        result = {status};
      } else if (current.status === 'unknown') {
        state.prepare('UPDATE outbox SET status=? WHERE requestKey=?').run(status, requestKey);
        result = {status};
      } else {
        const currentEvidence = deliveryEvidence.get(current.status);
        const incomingEvidence = deliveryEvidence.get(status);
        if (currentEvidence === undefined || incomingEvidence === undefined) throw new WorkerError('LEDGER_INVALID');
        if (incomingEvidence > currentEvidence) {
          state.prepare('UPDATE outbox SET status=? WHERE requestKey=?').run(status, requestKey);
          result = {status, upgraded:true};
        } else {
          result = {status:current.status};
        }
      }
    } else if (method === 'claim' || method === 'pending') {
      const {generation} = params;
      if (typeof generation !== 'string' || !generation.length) throw new WorkerError('INVALID_REQUEST');
      const cutoff = parseCutover(params.cutover);
      if (!Number.isFinite(cutoff) || cutoff > clock()) throw new WorkerError('CUTOVER_INVALID');
      const epoch = state.prepare('SELECT * FROM epochs ORDER BY rowid DESC LIMIT 1').get();
      if (epoch && epoch.generation !== generation &&
          state.prepare('SELECT 1 FROM epochs WHERE generation=?').get(generation)) {
        throw new WorkerError('GENERATION_REUSED');
      }
      if (epoch && epoch.cutoff !== cutoff) throw new WorkerError('CUTOVER_MISMATCH');
      const pending = state.prepare("SELECT requestKey,eventId,createdAtMs FROM outbox WHERE status='unknown' LIMIT 1").get();
      if (method === 'pending' && !pending) {
        state.exec('COMMIT');
        return {status:'idle'};
      }
      inbox = new DatabaseSync(config.inbox, {readOnly:true});
      ops = new DatabaseSync(config.ops, {readOnly:true});
      if (method === 'pending') {
        result = retryReservation(pending, inbox, ops, clock());
      } else if (!epoch || generation !== epoch.generation) {
        inbox.exec('BEGIN');
        const exclude = state.prepare('INSERT OR IGNORE INTO excluded_events VALUES(?)');
        let cursor = 0;
        let seenPostCutover = false;
        for (const row of inbox.prepare('SELECT rowid,id,receivedAt FROM events ORDER BY rowid').iterate()) {
          const received = timestamp(row.receivedAt);
          if (received > cutoff) {
            seenPostCutover = true;
            continue;
          }
          exclude.run(idHash(row.id));
          // Later pre-cutover rows can be interleaved with arrivals that still need scanning.
          if (received <= cutoff && !seenPostCutover) cursor = row.rowid;
        }
        inbox.exec('COMMIT');
        state.prepare('INSERT INTO epochs VALUES(?,?,?)').run(generation, cutoff, cursor);
        result = {status:'baseline'};
      } else if (pending) {
        result = retryReservation(pending, inbox, ops, clock());
      } else {
        ({result, skipped} = claimNext(state, inbox, ops, epoch, clock));
      }
    } else throw new WorkerError('INVALID_REQUEST');
    state.exec('COMMIT');
    for (let i = 0; i < skipped; i++) {
      report({code:'EVENT_SKIPPED',phase:'claim',attempt:1,nextRetryMs:5000,permanent:false});
    }
    return result;
  } finally {
    ops?.close();
    inbox?.close();
    state.close(); // Rolls back any incomplete claim or acknowledgement.
  }
}

function selected(requestKey, row, original) {
  return {requestKey, event: {id:row.id,type:row.type,platform:row.platform,
    occurredAt:original.occurredAt,receivedAt:row.receivedAt,
    subjectId:row.subjectId,conversationId:row.conversationId}};
}

function retryReservation(pending, inbox, ops, now) {
  if (!Number.isSafeInteger(pending.createdAtMs) || pending.createdAtMs > now ||
      pending.createdAtMs < now - reservationMaxAgeMs) return {status:'stale'};
  const row = inbox.prepare('SELECT id,type,platform,receivedAt,subjectId,conversationId FROM events WHERE id=?').get(pending.eventId);
  const original = ops.prepare('SELECT type,platformCode,occurredAt FROM events WHERE id=?').get(pending.eventId);
  if (!row || !original) throw new WorkerError('SOURCES_UNAVAILABLE');
  return selected(pending.requestKey, row, original);
}

function claimNext(state, inbox, ops, epoch, clock) {
  let skipped = 0;
  let result = {status:'idle'};
  const rows = inbox.prepare('SELECT rowid,id,type,platform,source,createdAt,receivedAt,subjectId,conversationId FROM events WHERE rowid>? ORDER BY rowid LIMIT 100').all(epoch.cursor);
  // All visible inbox arrivals precede this observation, including pushes during lock acquisition.
  const now = clock();
  const excluded = state.prepare('SELECT 1 FROM excluded_events WHERE id_hash=?');
  const lookup = ops.prepare('SELECT type,platformCode,occurredAt FROM events WHERE id=?');
  const reserved = state.prepare('SELECT 1 FROM outbox WHERE eventId=? AND action=?');
  const insert = state.prepare("INSERT INTO outbox(requestKey,eventId,target,action,status,createdAtMs) VALUES(?,?,?,?,'unknown',?)");
  let cursor = epoch.cursor;
  for (const row of rows) {
    const created = timestamp(row.createdAt);
    const received = timestamp(row.receivedAt);
    if (row.source !== 'push' || !['comment.created','dm.received'].includes(row.type) ||
        !(created > epoch.cutoff && received > epoch.cutoff) || excluded.get(idHash(row.id)) ||
        reserved.get(row.id,action)) {
      cursor = row.rowid;
      continue;
    }
    const original = lookup.get(row.id);
    const occurred = original?.occurredAt == null ? null : timestamp(original.occurredAt);
    if (original && (original.type !== row.type || original.platformCode !== row.platform ||
        (occurred !== null && !(occurred > epoch.cutoff)))) {
      cursor = row.rowid;
      continue;
    }
    const latest = Math.max(created, received, occurred ?? -Infinity);
    const tooFarAhead = latest - now > eventWaitMs;
    if (!original || latest > now) {
      if (!tooFarAhead && now - received <= eventWaitMs) break;
      skipped++;
      cursor = row.rowid;
      continue;
    }
    const key = createHash('sha256').update(JSON.stringify([target,row.id,action])).digest('hex');
    // Keep the cursor before the reserved event until it reaches a terminal outcome.
    insert.run(key,row.id,target,action,now);
    result = selected(key, row, original);
    break;
  }
  if (cursor !== epoch.cursor) {
    state.prepare('UPDATE epochs SET cursor=? WHERE generation=?').run(cursor, epoch.generation);
  }
  return {result, skipped};
}

function handleRequest(directory, line) {
  let id = null;
  let method = 'unknown';
  try {
    const request = JSON.parse(line);
    id = request.id;
    if (!['progress', 'report', 'claim', 'pending', 'accept', 'finish'].includes(request.method)) throw new WorkerError('INVALID_REQUEST');
    method = request.method;
    const result = method === 'progress' ? progress(request.params) :
      method === 'report' ? report(request.params) : operate(directory, method, request.params);
    return {jsonrpc: '2.0', id, result};
  } catch (error) {
    const code = error instanceof WorkerError ? error.code :
      ['claim', 'pending', 'accept', 'finish'].includes(method) ? 'SQLITE_ERROR' : 'INVALID_REQUEST';
    log({code, phase: method});
    return {jsonrpc: '2.0', id, error: {
      code: -32000, message: 'community consumer operation failed', data: {code}
    }};
  }
}

module.exports = {operate, handleRequest};
if (require.main === module) {
  const directory = path.join(os.homedir(), '.config', 'maitian-community');
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    process.stdout.write(JSON.stringify(handleRequest(directory, line)) + '\n');
  });
}
