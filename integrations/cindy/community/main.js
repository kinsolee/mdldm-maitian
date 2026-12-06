// Release staging substitutes the activation identifier, canonical session and fixed cutover.
// The source package is inert, including when accidentally installed.
const activation = null;
const session = null;
const cutover = null;
const target = Object.freeze({kind: 'bot', id: 'bot_1796470231848_1jq943'});
const version = '0.1.2';
const hostTimeouts = Object.freeze({resolve: 15000, send: 30000, ledger: 15000, report: 5000});
const normalDelay = 5000;
const maxDelay = 300000;
const ledgerStops = new Set(['LEDGER_INVALID', 'CUTOVER_INVALID', 'CUTOVER_MISMATCH', 'GENERATION_REUSED']);

class ConsumerError extends Error {
  constructor(code, phase, permanent = false) {
    super(code);
    this.code = code;
    this.phase = phase;
    this.permanent = permanent;
  }
}

async function withTimeout(operation, timeoutMs, code, phase) {
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new ConsumerError(code, phase)), timeoutMs);
    });
    return await Promise.race([deadline, Promise.resolve().then(operation)]);
  } finally {
    clearTimeout(timer);
  }
}

function targetFailure(error, phase, fallback) {
  if (error?.code === 'PERMISSION_DENIED' || error?.code === 'PERMISSION_REVOKED') {
    return new ConsumerError('PERMISSION_DENIED', phase, true);
  }
  // Cindy 0.1.160 only forwards code. Retain retryable for later targets bridges.
  if (error?.retryable === false) return new ConsumerError('TARGET_REQUEST_REJECTED', phase, true);
  return new ConsumerError(fallback, phase);
}

async function consume(host, generation, task, switchedAt, {
  timeouts = hostTimeouts, progress = () => {},
} = {}) {
  if (!generation || !task || !switchedAt) return 'disabled';
  if (typeof host?.targets?.resolve !== 'function' || typeof host.targets.send !== 'function' ||
      typeof host?.node?.request !== 'function') {
    throw new ConsumerError('MISSING_CAPABILITY', 'startup');
  }
  let owner;
  try {
    owner = await withTimeout(() => host.targets.resolve({session: task}),
      timeouts.resolve, 'RESOLVE_TIMEOUT', 'resolve');
  } catch (error) {
    if (error instanceof ConsumerError) throw error;
    throw targetFailure(error, 'resolve', 'RESOLVE_FAILED');
  }
  if (owner?.kind !== target.kind || owner.id !== target.id) {
    throw new ConsumerError('OWNER_MISMATCH', 'resolve', true);
  }
  await progress({code: 'RESOLVED'});
  const rpc = async (method, params) => {
    let response;
    try {
      response = await withTimeout(() => host.node.request({method, params}),
        timeouts.ledger, 'LEDGER_TIMEOUT', method);
    } catch (error) {
      if (error instanceof ConsumerError) throw error;
      throw new ConsumerError('LEDGER_UNAVAILABLE', method);
    }
    if (response?.errorCode === 'TIMEOUT') throw new ConsumerError('LEDGER_TIMEOUT', method);
    if (!response?.ok) {
      const code = response?.data?.code;
      if (response?.errorCode === 'PROTOCOL_ERROR' && ledgerStops.has(code)) {
        throw new ConsumerError(code, method, true);
      }
      throw new ConsumerError('LEDGER_UNAVAILABLE', method);
    }
    if (!response.result) throw new ConsumerError('LEDGER_UNAVAILABLE', method);
    return response.result;
  };
  const claim = await rpc('claim', {generation, cutover: switchedAt});
  const status = claim.requestKey ? 'selected' : claim.status;
  if (status === 'baseline' || status === 'idle' || status === 'selected') {
    await progress({code: 'CLAIMED', status});
  }
  if (!claim.requestKey) return claim.status;
  let receipt;
  try {
    receipt = await withTimeout(() => host.targets.send({
      target, delivery: 'queue', requestKey: claim.requestKey,
      text: '麦田社群内部事件通知，仅记录元数据。禁止对外操作。\n' + JSON.stringify(claim.event)
    }), timeouts.send, 'SEND_TIMEOUT', 'send');
  } catch (error) {
    if (error instanceof ConsumerError) throw error;
    const code = error?.code;
    if (code === 'TASK_BUSY' || code === 'DELIVERY_REJECTED') {
      const permanentlyRejected = code === 'DELIVERY_REJECTED';
      try {
        await rpc('release', {requestKey: claim.requestKey, code});
      } catch (releaseError) {
        // A rejected delivery must stop even if the reservation was already deleted.
        if (permanentlyRejected) {
          const releaseCode = releaseError instanceof ConsumerError ? releaseError.code : 'LEDGER_UNAVAILABLE';
          throw new ConsumerError(releaseCode, 'release', true);
        }
        // After TASK_BUSY, a committed release allows a retry with the same key.
        // An uncommitted release leaves unknown and the next claim stops the loop.
        throw releaseError;
      }
      if (permanentlyRejected) throw new ConsumerError('TARGET_REQUEST_REJECTED', 'send', true);
    }
    // The host can report a permission change after sending. Keep the reservation.
    throw targetFailure({code}, 'send', 'SEND_FAILED');
  }
  if (receipt?.accepted !== true || receipt.delivery !== 'queue' || receipt.taskId !== task) {
    throw new ConsumerError('ACCEPTANCE_UNVERIFIED', 'send', true);
  }
  await progress({code: 'SENT'});
  await rpc('accept', {requestKey: claim.requestKey, task});
  await progress({code: 'ACCEPTED'});
  return 'accepted';
}

function startConsumer(getHost, generation, task, switchedAt, schedule = setTimeout, timeouts = hostTimeouts) {
  if (!generation || !task || !switchedAt) return;
  let started = false;
  let resolved = false;
  let previousClaimStatus;
  async function log(host, method, params) {
    try {
      const response = await withTimeout(() => host?.node?.request({method, params}),
        timeouts.report, 'LEDGER_TIMEOUT', 'report');
      if (response?.errorCode === 'TIMEOUT') throw new ConsumerError('LEDGER_TIMEOUT', 'report');
      if (response?.ok) return;
    } catch (error) {
      if (error instanceof ConsumerError) console.error('[maitian-community]', error.code, error.phase);
    }
    console.error('[maitian-community]', params.code, params.phase ?? method);
  }
  let attempt = 0;
  let delay = normalDelay;
  async function tick() {
    const host = getHost();
    try {
      if (!started && typeof host?.node?.request === 'function') {
        started = true;
        await log(host, 'progress', {code: 'STARTED', version});
      }
      const progress = async params => {
        if (params.code === 'RESOLVED') {
          if (resolved) return;
          resolved = true;
        }
        if (params.code === 'CLAIMED') {
          if (params.status === 'idle' && previousClaimStatus === 'idle') return;
          previousClaimStatus = params.status;
        }
        await log(host, 'progress', params);
      };
      const status = await consume(host, generation, task, switchedAt, {timeouts, progress});
      if (status === 'unknown') throw new ConsumerError('PREVIOUS_DELIVERY_UNKNOWN', 'claim', true);
      attempt = 0;
      delay = normalDelay;
    } catch (error) {
      const {code, phase, permanent} = error instanceof ConsumerError
        ? error : new ConsumerError('UNEXPECTED_FAILURE', 'tick');
      resolved = false;
      previousClaimStatus = undefined;
      attempt++;
      await log(host, 'report', {
        code, phase, attempt, nextRetryMs: permanent ? null : delay, permanent
      });
      if (permanent) return;
      schedule(tick, delay);
      delay = Math.min(delay * 2, maxDelay);
      return;
    }
    schedule(tick, normalDelay);
  }
  return tick();
}

if (activation && session && cutover) {
  void startConsumer(() => typeof cindy === 'undefined' ? undefined : cindy, activation, session, cutover);
}
