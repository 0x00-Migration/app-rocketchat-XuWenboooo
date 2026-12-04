const channelHeader = () => document.querySelector('[data-dopame-channel-id]');

function viewIdentity() {
  const data = channelHeader()?.dataset;
  if (!data || data.dopameConnection !== 'connected' || data.dopameStreamReady !== 'true' ||
      !/^[1-9][0-9]*$/.test(data.dopameWindowId ?? '')) return null;
  return {
    windowId: data.dopameWindowId,
    pageId: data.dopamePageId,
    roomId: data.dopameChannelId,
    userId: data.dopameUserId,
    openId: sessionStorage.getItem('dopame:channel-action-open'),
  };
}

export function connectChannelActionViews(publish) {
  const bus = new BroadcastChannel('rocketchat-channel-actions');
  const pending = new Map();
  const arrivals = new Map();
  const matches = (view, target) => view && view.roomId === target.roomId && view.userId === target.userId &&
    (target.openId ? view.openId === target.openId : view.windowId === target.windowId);

  window.addEventListener('new-message', ({ detail }) => {
    const view = viewIdentity();
    if (!view || !detail?._id || detail.rid !== view.roomId) return;
    arrivals.set(detail._id, { text: detail.msg, authorId: detail.u?._id, roomId: detail.rid, receivedAt: new Date().toISOString() });
    if (arrivals.size > 200) arrivals.delete(arrivals.keys().next().value);
  });

  async function readView(request) {
    const view = viewIdentity();
    if (!matches(view, request)) return null;
    if (request.kind === 'ready') return view;
    if (request.kind === 'send') return publish(request);
    const message = arrivals.get(request.messageId);
    const row = document.querySelector(`[data-mid="${CSS.escape(request.messageId)}"]`);
    if (message?.text !== request.text || message?.authorId !== view.userId || message?.roomId !== view.roomId ||
        !row?.getClientRects().length || !row.textContent.includes(request.text)) return null;
    return { ...view, ...message, messageId: request.messageId, displayedAt: new Date().toISOString() };
  }

  bus.onmessage = async ({ data }) => {
    if (data?.direction === 'response') {
      pending.get(data.callId)?.(data.result);
      return;
    }
    if (data?.direction !== 'request' || !matches(viewIdentity(), data)) return;
    const result = await readView(data);
    bus.postMessage({ direction: 'response', callId: data.callId, result });
  };

  async function invoke(request, signal) {
    if (signal?.aborted) return null;
    if (matches(viewIdentity(), request)) return readView(request);
    const callId = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (result) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        pending.delete(callId);
        resolve(result);
      };
      const abort = () => finish(null);
      const timer = setTimeout(abort, request.kind === 'send' ? 46_000 : 400);
      pending.set(callId, finish);
      signal?.addEventListener('abort', abort, { once: true });
      bus.postMessage({ ...request, direction: 'request', callId });
    });
  }

  return {
    send: (request, signal) => invoke({ ...request, kind: 'send' }, signal),
    async wait(request, signal, timeout = 12_000) {
      const deadline = performance.now() + timeout;
      while (!signal?.aborted && performance.now() < deadline) {
        const result = await invoke(request, signal);
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 120));
      }
      return null;
    },
  };
}
