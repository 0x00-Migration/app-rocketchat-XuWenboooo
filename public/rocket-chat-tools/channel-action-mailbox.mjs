const pause = (milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds));
const keyFor = (target) => target.openId ? `open:${target.openId}` : `page:${target.pageId}`;

function openMailbox() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('dopame-rocketchat-channel-actions', 1);
    request.onupgradeneeded = () => {
      const calls = request.result.createObjectStore('calls', { keyPath: 'id' });
      calls.createIndex('target', 'target');
      calls.createIndex('deadline', 'deadline');
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
}

export function connectChannelActionMailbox(currentView, handle) {
  // Official Dopame WebViews share IndexedDB, while BroadcastChannel is unavailable
  // across their processes. Keep only pending requests and short-lived replies here.
  let database;

  async function use(mode, access) {
    database ??= openMailbox().catch(() => null);
    const opened = await database;
    if (!opened) return null;
    return new Promise((resolve, reject) => {
      const transaction = opened.transaction('calls', mode);
      let value;
      transaction.oncomplete = () => resolve(value);
      transaction.onabort = () => reject(transaction.error);
      access(transaction.objectStore('calls'), result => { value = result; });
    });
  }

  async function reply(id, result) {
    await use('readwrite', (calls) => {
      const read = calls.get(id);
      read.onsuccess = () => {
        if (read.result?.deadline > Date.now()) calls.put({ ...read.result, result });
      };
    });
  }

  function lookup(id) {
    return use('readonly', (calls, output) => {
      const read = calls.get(id);
      read.onsuccess = () => output(read.result);
    });
  }

  function claim(view) {
    return use('readwrite', (calls, output) => {
      const keys = [keyFor({ pageId: view.pageId })];
      if (view.openId) keys.push(keyFor({ openId: view.openId }));
      const claimed = [];
      output(claimed);
      for (const key of keys) {
        const read = calls.index('target').getAll(key);
        read.onsuccess = () => {
          for (const call of read.result) {
            if (call.deadline <= Date.now()) {
              calls.delete(call.id);
            } else {
              const { id, deadline, request } = call;
              // Remove the target index and input before acting. The same call
              // cannot be claimed twice, even by overlapping browser tasks.
              calls.put({ id, deadline });
              claimed.push({ id, request });
            }
          }
        };
      }
    });
  }

  async function poll() {
    try {
      const view = currentView();
      if (!view) return;
      const calls = await claim(view);
      for (const { id, request } of calls ?? []) {
        if (!((await lookup(id))?.deadline > Date.now())) continue;
        try {
          await reply(id, await handle(request));
        } catch {
          await reply(id, null);
        }
      }
    } finally {
      setTimeout(() => { void poll().catch(() => {}); }, 200);
    }
  }
  void poll().catch(() => {});

  return async (request, signal, timeout) => {
    if (signal?.aborted) return null;
    const id = crypto.randomUUID();
    const deadline = Date.now() + timeout;
    try {
      await use('readwrite', (calls) => {
        const expired = calls.index('deadline').openKeyCursor(IDBKeyRange.upperBound(Date.now()));
        expired.onsuccess = () => {
          const cursor = expired.result;
          if (!cursor) return;
          calls.delete(cursor.primaryKey);
          cursor.continue();
        };
        if (!signal?.aborted) calls.add({ id, deadline, target: keyFor(request), request });
      });
      while (!signal?.aborted && Date.now() < deadline) {
        const found = await lookup(id);
        if (!found || Object.hasOwn(found, 'result')) return found?.result ?? null;
        await pause(100);
      }
      return null;
    } finally {
      await use('readwrite', calls => calls.delete(id)).catch(() => {});
    }
  };
}
