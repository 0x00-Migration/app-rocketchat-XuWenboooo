import { open } from 'acde:open';
import { window as appWindow } from 'acde:window';

window.dopameDownloads = {
  async pickFile(maximumBytes) {
    const { pickFromDownloads } = await import('/rocket-chat-tools/downloads.mjs');
    return pickFromDownloads(maximumBytes);
  },
};

function channelPath({ type, name }) {
  if ((type !== 'c' && type !== 'p') || typeof name !== 'string' || !name ||
      name === '.' || name === '..' || /[\/\\\u0000-\u001f\u007f]/.test(name)) {
    return null;
  }
  return `/${type === 'c' ? 'channel' : 'group'}/${encodeURIComponent(name)}`;
}

appWindow.on('request', request => {
  if (request?.kind !== 'open-channel') return;
  const path = channelPath(request);
  if (!path) return;
  if (typeof request.actionOpenId === 'string' && /^[a-f\d-]{36}$/.test(request.actionOpenId)) {
    sessionStorage.setItem('dopame:channel-action-open', request.actionOpenId);
  } else {
    sessionStorage.removeItem('dopame:channel-action-open');
  }
  if (location.pathname !== path) location.replace(path);
});

window.dopameChannels = {
  get windowId() { return appWindow.id; },
  pageId: crypto.randomUUID().replaceAll('-', ''),
  async openChannel(channel, actionOpenId) {
    if (!channelPath(channel)) throw new Error('Invalid channel target');
    return open('rocketchat', {
      kind: 'open-channel', type: channel.type, name: channel.name,
      ...(actionOpenId ? { actionOpenId } : {}),
    }, { newWindow: true });
  },
};
window.dispatchEvent(new Event('dopame:channels-ready'));

let savingAttachment = false;
let statusTimer;
let attachmentStatus;

function announceAttachment(message, duration = 8000) {
  if (!attachmentStatus?.isConnected) {
    attachmentStatus = document.createElement('div');
    attachmentStatus.setAttribute('role', 'status');
    Object.assign(attachmentStatus.style, {
      position: 'fixed', top: '4.5rem', right: '1rem', zIndex: '1000',
      maxWidth: 'min(28rem, calc(100vw - 2rem))', padding: '0.75rem 1rem',
      border: '1px solid GrayText', borderRadius: '0.4rem',
      background: 'Canvas', color: 'CanvasText', overflowWrap: 'anywhere',
    });
    document.body.append(attachmentStatus);
  }
  attachmentStatus.textContent = message;
  clearTimeout(statusTimer);
  if (duration) statusTimer = setTimeout(() => attachmentStatus?.remove(), duration);
}

async function saveAttachment(url, name) {
  const chinese = (document.documentElement.lang || navigator.language).startsWith('zh');
  const message = (zh, en) => chinese ? zh : en;
  if (savingAttachment) {
    announceAttachment(message('文件正在另存，请稍候。', 'A file is being saved.'), 0);
    return;
  }

  savingAttachment = true;
  let writer;
  let reader;
  try {
    const handle = await window.showSaveFilePicker({ suggestedName: name });
    announceAttachment(message(`正在另存 ${name}`, `Saving ${name}`), 0);
    const response = await fetch(url, { credentials: 'same-origin' });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);

    writer = await handle.createWritable();
    reader = response.body.getReader();
    let bytesSaved = 0;
    let nextUpdate = Date.now() + 500;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      await writer.write(value);
      bytesSaved += value.byteLength;
      if (Date.now() >= nextUpdate) {
        const progress = `${(bytesSaved / 2 ** 20).toFixed(1)} MiB`;
        announceAttachment(message(`正在另存 ${name}（${progress}）`, `Saving ${name} (${progress})`), 0);
        nextUpdate = Date.now() + 500;
      }
    }
    await writer.close();
    announceAttachment(message(`已另存 ${name}`, `Saved ${name}`));
  } catch (error) {
    if (reader) await reader.cancel().catch(() => {});
    if (writer?.abort) await writer.abort().catch(() => {});
    announceAttachment(error.name === 'AbortError'
      ? message('已取消另存。', 'Save cancelled.')
      : message(`无法另存 ${name}，请重试。`, `Couldn't save ${name}. Try again.`));
  } finally {
    reader?.releaseLock();
    savingAttachment = false;
  }
}

document.addEventListener('click', event => {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
  const anchor = event.target?.closest?.('a[data-dopame-save-attachment][download]');
  if (!anchor?.download) return;
  const download = new URL(anchor.href);
  if (download.origin !== location.origin || !download.pathname.startsWith('/file-upload/')) return;
  const name = anchor.download.split(/[\\/]/).at(-1) || 'attachment';
  event.preventDefault();
  void import('/rocket-chat-tools/downloads.mjs').then(({ showAttachmentDestinations }) => {
    showAttachmentDestinations(download, name, saveAttachment);
  }).catch(() => {
    announceAttachment((document.documentElement.lang || navigator.language).startsWith('zh')
      ? '下载界面无法打开。请检查文件权限。' : 'Could not open the download dialog. Check file permissions.');
  });
}, { capture: true });

import('/rocket-chat-tools/panel.mjs').catch((error) => console.warn('Rocket.Chat channel tools:', error.message));
import('/rocket-chat-tools/register.mjs').catch((error) => console.warn('Rocket.Chat actions:', error.message));
