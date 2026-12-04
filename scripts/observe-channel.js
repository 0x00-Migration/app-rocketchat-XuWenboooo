// Evaluate in the target Rocket.Chat window with acdev eval.
(() => {
  window.rocketChatChannelCheck?.stop();
  const identity = () => {
    let sharedLoginStored = null;
    try {
      sharedLoginStored = Boolean(localStorage.getItem('Meteor.userId'));
    } catch {
      // An unavailable storage partition is itself useful to diagnose login recovery.
    }
    const header = document.querySelector('[data-dopame-channel-id]');
    return {
      path: location.pathname,
      windowId: header?.dataset.dopameWindowId ?? null,
      pageId: window.dopameChannels?.pageId ?? null,
      roomId: header?.dataset.dopameChannelId ?? null,
      userId: window.dopameAuthenticatedUser ?? header?.dataset.dopameUserId ?? null,
      connection: header?.dataset.dopameConnection ?? null,
      streamReady: header?.dataset.dopameStreamReady === 'true',
      sharedLoginStored,
    };
  };
  const trace = { sends: [], events: [], displayed: [] };
  let markers = [];
  let started = null;
  let originalFetch;
  const now = () => new Date().toISOString();

  const recordSend = event => {
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey ||
        event.metaKey || event.isComposing || event.repeat) return;
    const editor = event.target.closest?.('textarea, [contenteditable="true"]');
    const text = (editor?.value ?? editor?.textContent)?.trim();
    if (markers.includes(text)) trace.sends.push({ text, at: now(), source: 'composer' });
  };

  function recordActionSend(resource, options) {
    if (resource === '/api/v1/chat.sendMessage' && options?.method === 'POST' && typeof options.body === 'string') {
      try {
        const { message } = JSON.parse(options.body);
        if (message?.rid === started?.roomId && markers.includes(message.msg)) {
          trace.sends.push({ text: message.msg, id: message._id, at: now(), source: 'application-action' });
        }
      } catch {
        // A request outside this sample must still reach the original fetch.
      }
    }
    return Reflect.apply(originalFetch, this, arguments);
  }

  const recordEvent = ({ detail }) => {
    if (detail?.rid === started?.roomId && markers.includes(detail.msg)) {
      trace.events.push({ id: detail._id, text: detail.msg, author: detail.u?._id, rid: detail.rid, at: now() });
    }
  };

  const observer = new MutationObserver(function captureDisplayed() {
    for (const element of document.querySelectorAll('[data-mid]')) {
      const text = markers.find(marker => element.textContent.includes(marker));
      const id = element.getAttribute('data-mid');
      if (!text || !id || !element.getClientRects().length ||
          trace.displayed.some(record => record.id === id && record.text === text)) continue;
      trace.displayed.push({ id, text, at: now() });
    }
  });

  const stop = () => {
    if (window.fetch === recordActionSend) window.fetch = originalFetch;
    document.removeEventListener('keydown', recordSend, true);
    window.removeEventListener('new-message', recordEvent);
    observer.disconnect();
  };

  window.rocketChatChannelCheck = {
    identity,
    start(texts) {
      if (!Array.isArray(texts) || texts.length !== 2 || new Set(texts).size !== 2 ||
          !texts.every(text => typeof text === 'string' && text.startsWith('RC-LIVE-'))) {
        throw new Error('Use the two generated RC-LIVE markers.');
      }
      stop();
      markers = texts;
      for (const list of Object.values(trace)) list.length = 0;
      started = identity();
      originalFetch = window.fetch;
      window.fetch = recordActionSend;
      document.addEventListener('keydown', recordSend, true);
      window.addEventListener('new-message', recordEvent);
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      return started;
    },
    snapshot() {
      // Also read already-rendered rows when starting this probe after reopening.
      const history = Array.from(document.querySelectorAll('[data-mid]')).flatMap(element =>
        markers.filter(marker => element.textContent.includes(marker)).map(text => ({
          id: element.getAttribute('data-mid'), text,
        }))
      );
      return { started, current: identity(), ...trace, history, capturedAt: now() };
    },
    stop,
  };
  return identity();
})()
