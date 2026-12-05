// Release staging substitutes the reviewed activation identifier and canonical session.
// The source package is inert, including when accidentally installed.
const activation = null;
const session = null;
const target = Object.freeze({kind: 'bot', id: 'bot_1796470231848_1jq943'});

async function consume(host, generation, task) {
  if (!generation) return 'disabled';
  if (!task || !host?.targets?.resolve || !host.targets.send) throw Error('missing target capability or session');
  const owner = await host.targets.resolve({session: task});
  if (owner?.kind !== target.kind || owner.id !== target.id) throw Error('unverified task owner');
  const rpc = async (method, params) => {
    const response = await host.node.request({method, params});
    if (!response?.ok) throw Error('community ledger unavailable');
    return response.result;
  };
  const claim = await rpc('claim', {generation});
  if (!claim.requestKey) return claim.status;
  const receipt = await host.targets.send({
    target, delivery: 'queue', requestKey: claim.requestKey,
    text: '麦田社群内部事件通知，仅记录元数据。禁止对外操作。\n' + JSON.stringify(claim.event)
  });
  if (receipt?.accepted !== true || receipt.delivery !== 'queue' || receipt.taskId !== task)
    throw Error('unverified acceptance');
  await rpc('accept', {requestKey: claim.requestKey, task});
  return 'accepted';
}

if (activation && session) {
  async function tick() {
    try {
      const status = await consume(cindy, activation, session);
      if (status === 'unknown') throw Error('unresolved previous delivery');
    } catch {
      console.error('麦田社群消费者暂停，请检查归属和独立发件账。');
      return;
    }
    setTimeout(tick, 5000);
  }
  void tick();
}
