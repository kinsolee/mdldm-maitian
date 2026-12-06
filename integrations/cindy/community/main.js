// Release staging substitutes the activation identifier, canonical session and fixed cutover.
// The source package is inert, including when accidentally installed.
const activation = null;
const session = null;
const cutover = null;
const target = Object.freeze({kind: 'bot', id: 'bot_1796470231848_1jq943'});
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

function targetFailure(error, phase, fallback) {
  if (error?.code === 'PERMISSION_DENIED' || error?.code === 'PERMISSION_REVOKED') {
    return new ConsumerError('PERMISSION_DENIED', phase, true);
  }
  // Cindy 0.1.160 only forwards code. Retain retryable for later targets bridges.
  if (error?.retryable === false) return new ConsumerError('TARGET_REQUEST_REJECTED', phase, true);
  return new ConsumerError(fallback, phase);
}

async function consume(host, generation, task, switchedAt) {
  if (!generation || !task || !switchedAt) return 'disabled';
  if (typeof host?.targets?.resolve !== 'function' || typeof host.targets.send !== 'function' ||
      typeof host?.node?.request !== 'function') {
    throw new ConsumerError('MISSING_CAPABILITY', 'startup');
  }
  let owner;
  try {
    owner = await host.targets.resolve({session: task});
  } catch (error) {
    throw targetFailure(error, 'resolve', 'RESOLVE_FAILED');
  }
  if (owner?.kind !== target.kind || owner.id !== target.id) {
    throw new ConsumerError('OWNER_MISMATCH', 'resolve', true);
  }
  const rpc = async (method, params) => {
    let response;
    try {
      response = await host.node.request({method, params});
    } catch {
      throw new ConsumerError('LEDGER_UNAVAILABLE', method);
    }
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
  if (!claim.requestKey) return claim.status;
  let receipt;
  try {
    receipt = await host.targets.send({
      target, delivery: 'queue', requestKey: claim.requestKey,
      text: '麦田社群内部事件通知，仅记录元数据。禁止对外操作。\n' + JSON.stringify(claim.event)
    });
  } catch (error) {
    const code = error?.code;
    if (code === 'TASK_BUSY' || code === 'DELIVERY_REJECTED') {
      await rpc('release', {requestKey: claim.requestKey, code});
      if (code === 'DELIVERY_REJECTED') throw new ConsumerError('TARGET_REQUEST_REJECTED', 'send', true);
    }
    // The host can report a permission change after sending. Keep the reservation.
    throw targetFailure({code}, 'send', 'SEND_FAILED');
  }
  if (receipt?.accepted !== true || receipt.delivery !== 'queue' || receipt.taskId !== task) {
    throw new ConsumerError('ACCEPTANCE_UNVERIFIED', 'send', true);
  }
  await rpc('accept', {requestKey: claim.requestKey, task});
  return 'accepted';
}

function startConsumer(getHost, generation, task, switchedAt, schedule = setTimeout) {
  if (!generation || !task || !switchedAt) return;
  let attempt = 0;
  let delay = normalDelay;
  async function tick() {
    const host = getHost();
    try {
      const status = await consume(host, generation, task, switchedAt);
      if (status === 'unknown') throw new ConsumerError('PREVIOUS_DELIVERY_UNKNOWN', 'claim', true);
      attempt = 0;
      delay = normalDelay;
    } catch (error) {
      const {code, phase, permanent} = error instanceof ConsumerError
        ? error : new ConsumerError('UNEXPECTED_FAILURE', 'tick');
      attempt++;
      try {
        const report = await host?.node?.request({method: 'report', params: {
          code, phase, attempt, nextRetryMs: permanent ? null : delay, permanent
        }});
        if (!report?.ok) console.error('[maitian-community]', code, phase);
      } catch {
        console.error('[maitian-community]', code, phase);
      }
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
