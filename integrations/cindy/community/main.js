// Release staging substitutes the activation identifier and fixed cutover.
// The source package is inert, including when accidentally installed.
const activation = null;
const cutover = null;
const eventType = 'maitian.interaction';
const maxEventIdLength = 256;
const maxLookupIdLength = 200;
const version = '0.2.0';
const hostTimeouts = Object.freeze({routine: 5000, publish: 30000, ledger: 15000, report: 5000});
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

async function consume(host, generation, switchedAt, {
  timeouts = hostTimeouts, progress = () => {}, delivery = {}, pendingOnly = false,
} = {}) {
  if (!generation || !switchedAt) return 'disabled';
  if (typeof host?.send !== 'function' || typeof host?.node?.request !== 'function') {
    throw new ConsumerError('MISSING_CAPABILITY', 'startup');
  }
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
  const recordOutcome = async (outcome = delivery.pending) => {
    // Keep a known outcome across ledger timeouts instead of publishing it again.
    delivery.pending = outcome;
    const {requestKey, eventId, status, code} = outcome;
    const settled = status === 'accepted'
      ? await rpc('accept', {requestKey, eventId})
      : await rpc('finish', {requestKey, eventId, status});
    delivery.pending = undefined;
    if (settled.upgraded) await progress({code: 'OUTCOME_UPGRADED'});
    if (settled.status === status) await progress({code});
    return settled.status;
  };
  if (delivery.pending) return recordOutcome();

  const claim = await rpc(pendingOnly ? 'pending' : 'claim', {generation, cutover: switchedAt});
  if (pendingOnly && !claim.requestKey) return claim.status;
  const status = claim.requestKey ? 'selected' : claim.status;
  if (status === 'baseline' || status === 'idle' || status === 'selected') {
    await progress({code: 'CLAIMED', status});
  }
  if (!claim.requestKey) return claim.status;
  const {id, type, platform, occurredAt, receivedAt, subjectId, conversationId} = claim.event;
  const reservation = {requestKey: claim.requestKey, eventId: id};
  if (id.length > maxEventIdLength) {
    return recordOutcome({...reservation, status: 'unpublishable', code: 'EVENT_ID_TOO_LONG'});
  }
  const tooLong = value => typeof value === 'string' && value.length > maxLookupIdLength;
  const lookupId = value => typeof value === 'string' && !tooLong(value) ? value : '';
  if (tooLong(subjectId) || tooLong(conversationId)) await progress({code: 'LOOKUP_ID_TOO_LONG'});
  const event = {
    id, type: eventType, occurredAt: Date.parse(occurredAt || receivedAt),
    subject: `${platform} ${type === 'comment.created' ? '新评论' : '新私信'}`.slice(0, 200),
    data: {
      eventId: id, eventType: type, platform, occurredAt: occurredAt ?? '', receivedAt,
      subjectId: lookupId(subjectId), conversationId: lookupId(conversationId)
    }
  };
  let receipt;
  try {
    receipt = await withTimeout(() => host.send({type: 'routine-request', action: 'publish', event}),
      timeouts.publish, 'PUBLISH_TIMEOUT', 'publish');
  } catch (error) {
    if (error instanceof ConsumerError) throw error;
    throw new ConsumerError('PUBLISH_FAILED', 'publish');
  }
  if (receipt?.ok !== true || (receipt.accepted !== undefined &&
      (!Number.isSafeInteger(receipt.accepted) || receipt.accepted < 0))) {
    throw new ConsumerError('PUBLISH_FAILED', 'publish');
  }
  if (receipt.accepted >= 1) {
    await progress({code: 'PUBLISHED'});
    return recordOutcome({...reservation, status: 'accepted', code: 'ACCEPTED'});
  }
  if (receipt.duplicate === true) {
    return recordOutcome({...reservation, status: 'duplicate_unconfirmed', code: 'DUPLICATE_UNCONFIRMED'});
  }
  if (receipt.accepted === 0) {
    return recordOutcome({...reservation, status: 'not_accepted', code: 'NOT_ACCEPTED'});
  }
  throw new ConsumerError('PUBLISH_FAILED', 'publish');
}

function startConsumer(getHost, generation, switchedAt, schedule = setTimeout, timeoutOverrides = hostTimeouts,
  cancelSchedule = clearTimeout) {
  if (!generation || !switchedAt) return;
  const timeouts = {...hostTimeouts, ...timeoutOverrides};
  let started = false;
  let subscribed = true;
  let idleWithoutSubscription = false;
  let routineHost;
  let attempt = 0;
  let delay = normalDelay;
  let scheduled;
  function scheduleTick(waitMs) {
    const timer = {};
    scheduled = timer;
    timer.handle = schedule(() => {
      if (scheduled !== timer) return;
      scheduled = undefined;
      return tick();
    }, waitMs);
  }
  const delivery = {};
  const routineRequest = (host, action, params = {}) => withTimeout(
    () => host.send({type: 'routine-request', action, ...params}),
    timeouts.routine, action === 'status' ? 'STATUS_TIMEOUT' : 'SUBSCRIPTIONS_TIMEOUT', action).catch(() => undefined);
  async function initializeRoutines(host) {
    routineHost = host;
    subscribed = true;
    let receivedPush = false;
    const applySubscriptions = subscriptions => {
      const wasSubscribed = subscribed;
      subscribed = subscriptions.some(subscription => !Array.isArray(subscription?.events) ||
        subscription.events.includes(eventType));
      if (subscribed && !wasSubscribed) {
        idleWithoutSubscription = false;
        delay = normalDelay;
        attempt = 0;
        if (scheduled) {
          cancelSchedule(scheduled.handle);
          scheduleTick(normalDelay);
        }
      }
    };
    host.onHostMessage?.(message => {
      if (routineHost !== host || message?.type !== 'routine-subscriptions' ||
          !Array.isArray(message.subscriptions)) return;
      receivedPush = true;
      applySubscriptions(message.subscriptions);
    });
    await routineRequest(host, 'status', {status: 'listening'});
    const response = await routineRequest(host, 'subscriptions');
    if (!receivedPush && response?.ok === true && Array.isArray(response.subscriptions)) {
      applySubscriptions(response.subscriptions);
    }
  }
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
  async function tick() {
    const host = getHost();
    try {
      if (!started && typeof host?.node?.request === 'function') {
        started = true;
        await log(host, 'progress', {code: 'STARTED', version});
      }
      if (typeof host?.node?.request === 'function' && typeof host.send === 'function' && routineHost !== host) {
        await initializeRoutines(host);
      }
      if (!subscribed) {
        if (!idleWithoutSubscription) {
          idleWithoutSubscription = true;
          await log(host, 'progress', {code: 'NO_SUBSCRIPTION'});
        }
        previousClaimStatus = undefined;
      }
      const progress = async params => {
        if (params.code === 'CLAIMED') {
          if (params.status === 'idle' && previousClaimStatus === 'idle') return;
          previousClaimStatus = params.status;
        }
        await log(host, 'progress', params);
      };
      const pendingOnly = !subscribed;
      const status = await consume(host, generation, switchedAt, {timeouts, progress, delivery, pendingOnly});
      if (status === 'stale') throw new ConsumerError('PREVIOUS_DELIVERY_STALE', pendingOnly ? 'pending' : 'claim', true);
      attempt = 0;
      if (!subscribed) {
        scheduleTick(delay);
        delay = Math.min(delay * 2, maxDelay);
        return;
      }
      delay = normalDelay;
    } catch (error) {
      const {code, phase, permanent} = error instanceof ConsumerError
        ? error : new ConsumerError('UNEXPECTED_FAILURE', 'tick');
      previousClaimStatus = undefined;
      attempt++;
      await log(host, 'report', {
        code, phase, attempt, nextRetryMs: permanent ? null : delay, permanent
      });
      if (permanent) {
        await routineRequest(host, 'status', {status: 'error'});
        return;
      }
      scheduleTick(delay);
      delay = Math.min(delay * 2, maxDelay);
      return;
    }
    scheduleTick(normalDelay);
  }
  return tick();
}

if (activation && cutover) {
  void startConsumer(() => typeof cindy === 'undefined' ? undefined : cindy, activation, cutover);
}
