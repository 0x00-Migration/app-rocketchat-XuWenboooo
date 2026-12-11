import { compareRoomSnapshots } from './compare-room-snapshots.mjs';
import { compareAttachmentStreams } from './compare-attachment-streams.mjs';
import { checkArchiveAttachments } from './check-archive-attachments.mjs';
import { readHandoverItems, saveHandoverItem } from './thread-handover.mjs';
import { listDownloadFiles, openDownloadFile, saveDownloadJson } from './downloads.mjs';

const maxManifestFile = 16 * 1024 * 1024;
const recordId = /^[A-Za-z0-9_-]{10,64}$/;
const theme = 'font: inherit; padding: 5px 9px; border: 1px solid GrayText; border-radius: 4px; color: ButtonText; background: ButtonFace; cursor: pointer';

function element(tag, text, props = {}) {
  const node = Object.assign(document.createElement(tag), props);
  if (text) node.textContent = text;
  return node;
}

function button(text, handler) {
  const control = element('button', text, { type: 'button' });
  control.style.cssText = theme;
  control.addEventListener('click', handler);
  return control;
}

function label(text, control) {
  const wrapper = element('label', text);
  wrapper.style.cssText = 'display: grid; gap: 4px; margin: 6px 0';
  wrapper.append(control);
  return wrapper;
}

function selector(items) {
  const menu = element('select');
  menu.append(...items.map(({ value, text }) => element('option', text, { value })));
  return menu;
}

function fileInput(name, { json = false, multiple = false } = {}) {
  const selected = feedback();
  const status = feedback();
  const menu = multiple ? element('div') : selector([]);
  if (multiple) {
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', '下载文件夹中的' + name);
  }
  const picker = element('div');
  picker.hidden = true;
  let files = [];
  const showFiles = () => { selected.textContent = files.map(file => file.name).join('、'); };
  const pick = operation('使用所选' + name, status, async () => {
    const names = multiple
      ? [...menu.querySelectorAll('input:checked')].map(input => input.value)
      : [menu.value].filter(Boolean);
    if (!names.length) throw new Error('请先选择文件。');
    files = await Promise.all(names.map(openDownloadFile));
    showFiles();
    picker.hidden = true;
  });
  picker.append(multiple ? menu : label('下载文件夹中的' + name, menu), pick);

  const list = operation('从下载文件夹选择' + name, status, async () => {
    picker.hidden = true;
    const names = await listDownloadFiles(json);
    if (!names.length) throw new Error('下载文件夹中没有符合要求的文件。');
    const options = multiple
      ? names.map(value => label(value, element('input', '', { type: 'checkbox', value })))
      : [element('option', '请选择', { value: '' }),
        ...names.map(value => element('option', value, { value }))];
    menu.replaceChildren(...options);
    picker.hidden = false;
  });

  let native;
  if (typeof window.showOpenFilePicker === 'function') {
    native = operation('选择' + name, status, async () => {
      const options = { multiple };
      if (json) options.types = [{ description: 'JSON', accept: { 'application/json': ['.json'] } }];
      const handles = await window.showOpenFilePicker(options);
      const chosen = await Promise.all(handles.map(handle => handle.getFile()));
      if (chosen.length) files = chosen;
      showFiles();
    });
  } else {
    const input = element('input', '', { type: 'file', accept: json ? '.json,application/json' : '', multiple });
    input.addEventListener('change', () => {
      if (input.files.length) files = [...input.files];
      showFiles();
    });
    native = label(name, input);
  }

  const control = element('div');
  control.append(list, picker, native, selected, status);
  return { control, get files() { return files; } };
}

function appendList(root, lines) {
  const list = element('ul');
  for (const line of lines) list.append(element('li', line));
  root.append(list);
}

function operation(text, feedback, handler) {
  return button(text, async (event) => {
    const control = event.currentTarget;
    control.disabled = true;
    feedback.textContent = '';
    try {
      await handler(feedback);
    } catch (error) {
      feedback.textContent = error.name === 'AbortError' ? '已取消。' : error.message || '操作失败，请重试。';
    } finally {
      control.disabled = false;
    }
  });
}

function feedback() {
  const node = element('div');
  node.setAttribute('role', 'status');
  node.style.cssText = 'margin: 6px 0 12px; overflow-wrap: anywhere';
  return node;
}

function section(dialog, title, nodes) {
  const details = element('details');
  details.append(element('summary', title), ...nodes);
  details.style.cssText = 'border-block-start: 1px solid GrayText; margin-block: 8px; padding-block: 8px';
  dialog.append(details);
  return details;
}

function contextFor(control) {
  const userId = window.dopameAuthenticatedUser;
  const roomId = control.dataset.dopameChannelId;
  const name = location.pathname.split('/')[2];
  const threadId = location.pathname.split('/thread/')[1];
  if (!userId || !name || (roomId !== 'GENERAL' && !recordId.test(roomId))) throw new Error('请先登录并打开一个频道。');
  return { userId, roomId, name, threadId: recordId.test(threadId ?? '') ? threadId : undefined };
}

function sessionHeaders(context) {
  const token = localStorage.getItem('Meteor.loginToken');
  if (!token || window.dopameAuthenticatedUser !== context.userId) throw new Error('请重新登录当前桌面会话。');
  return { 'x-user-id': context.userId, 'x-auth-token': token };
}

async function api(context, resource, query) {
  const response = await fetch(`/api/v1/${resource}?${new URLSearchParams(query)}`, {
    credentials: 'same-origin', headers: sessionHeaders(context),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) throw new Error(`无法读回当前会话的记录（HTTP ${response.status}）。`);
  return result;
}

async function channelMessages(context) {
  const result = await api(context, 'channels.history', { roomId: context.roomId, count: '100' });
  if (!Array.isArray(result.messages)) throw new Error('频道没有返回可用的消息记录。');
  return result.messages.filter(message => message.rid === context.roomId);
}

async function saveJson(suggestedName, produce, native) {
  if (!native) {
    const data = await produce();
    const timestamp = new Date().toISOString().replaceAll(':', '-');
    const name = suggestedName.replace(/\.json$/, '-' + timestamp + '.json');
    return { data, name: await saveDownloadJson(name, data) };
  }
  const handle = await window.showSaveFilePicker({ suggestedName });
  const data = await produce();
  const writable = await handle.createWritable();
  try {
    await writable.write(JSON.stringify(data, null, 2) + '\n');
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
  return { data, name: handle.name };
}

function exportButtons(text, output, handler) {
  const controls = [operation(text + '到下载文件夹', output, status => handler(status, false))];
  if (typeof window.showSaveFilePicker === 'function') {
    controls.push(operation(text + '到其他位置', output, status => handler(status, true)));
  }
  return controls;
}

async function readJson(input) {
  const file = input.files?.[0];
  if (!file || file.size > maxManifestFile) throw new Error('请选择 16 MiB 以下的 JSON 文件。');
  return JSON.parse(await file.text());
}

function snapshots(dialog, context) {
  const earlier = fileInput('较早的快照', { json: true });
  const later = fileInput('较晚的快照', { json: true });
  const output = feedback();
  section(dialog, '频道快照差异', [
    ...exportButtons('导出最近 100 条消息', output, async (status, native) => {
      const {data: archive, name} = await saveJson(`rocket-chat-${context.name}-snapshot.json`, async () => {
        const entries = await channelMessages(context);
        return {
          format: 'rocket-chat-dopame-room-snapshot', version: 1,
          room: { id: context.roomId, name: context.name }, exportedAt: new Date().toISOString(),
          messages: entries.filter(row => row._id && row.u?._id && row.ts).map(row => ({
            id: row._id, text: row.msg ?? '', authorId: row.u._id, sentAt: row.ts, threadId: row.tmid ?? null,
            attachments: (row.files ?? (row.file ? [row.file] : [])).map(file => ({ id: file._id, name: file.name })),
          })),
        };
      }, native);
      status.textContent = `已保存 ${archive.messages.length} 条带消息 ID 的记录到 ${name}。`;
    }),
    earlier.control, later.control,
    operation('逐条比较', output, async (status) => {
      const diff = compareRoomSnapshots(await readJson(earlier), await readJson(later));
      status.textContent = `修改 ${diff.changed.length} 条，新增 ${diff.added.length} 条，后份未收录 ${diff.missing.length} 条。`;
      appendList(status, [
        ...diff.changed.map(row => `修改 ${row.id}：${row.before.text} → ${row.after.text}`),
        ...diff.added.map(row => `新增 ${row.id}：${row.text}`),
        ...diff.missing.map(row => `后份未收录 ${row.id}：${row.text}`),
      ]);
    }), output,
  ]);
}

function availableAttachments() {
  const available = new Map();
  for (const link of document.querySelectorAll('a[data-dopame-save-attachment][download]')) {
    const url = new URL(link.href);
    const id = url.pathname.match(/^\/file-upload\/([^/]+)\//)?.[1];
    const messageId = link.closest('[data-mid]')?.dataset.mid;
    if (url.origin !== location.origin || !recordId.test(id ?? '') || !recordId.test(messageId ?? '')) continue;
    available.set(id, { id, messageId, url, name: link.download.split(/[\\/]/).at(-1) });
  }
  return available;
}

async function fileResponse(file) {
  const response = await fetch(file.url, { credentials: 'same-origin', signal: AbortSignal.timeout(40_000) });
  if (!response.ok || !response.body) throw new Error(`无法读取消息里的附件（HTTP ${response.status}）。`);
  return response;
}

async function manifestFileContent(response, name) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return new Blob(chunks);
      size += value.length;
      if (size > maxManifestFile) throw new Error(`附件 ${name} 超过离线清单的 16 MiB 单份上限。`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function attachmentComparison(dialog, available) {
  const choices = selector([...available.values()].map(file => ({ value: file.id, text: `${file.name} · ${file.messageId}` })));
  const input = fileInput('需要核验的本地文件');
  const output = feedback();
  section(dialog, '核验这条消息的附件', [
    label('已显示的普通附件', choices), input.control,
    operation('逐字节核验', output, async (status) => {
      const source = available.get(choices.value);
      const copy = input.files?.[0];
      if (!source || !copy) throw new Error('请先选定消息附件及本地文件。');
      status.textContent = '正在比较服务器内容与所选文件。';
      const response = await fileResponse(source);
      const result = await compareAttachmentStreams(response.body, copy.stream(), AbortSignal.timeout(60_000));
      status.textContent = result.matches
        ? `内容一致，已核验 ${result.bytesCompared} 字节。消息 ${source.messageId}，附件 ${source.id}。`
        : `内容有差异。已匹配 ${result.bytesCompared} 字节，${result.reason === 'length' ? '随后长度不同' : '下一字节不同'}。`;
    }), output,
  ]);
}

function handover(dialog, context) {
  const options = selector([]);
  const assignees = selector([]);
  const description = element('input', '', { maxLength: 250 });
  const state = selector([{ value: 'open', text: '待处理' }, { value: 'resolved', text: '完成' }]);
  const output = feedback();
  const existing = element('div');
  const members = new Map();
  function render() {
    existing.replaceChildren();
    const rows = readHandoverItems(localStorage, context);
    existing.append(element('p', `待处理 ${rows.filter(row => row.state === 'open').length} 项。`));
    for (const row of rows) {
      const jump = button('查看原回复', () => {
        const item = [...document.querySelectorAll('[data-mid]')].find(message => message.dataset.mid === row.messageId);
        if (!item) { output.textContent = '请在当前线程加载包含原回复的历史。'; return; }
        dialog.close();
        item.scrollIntoView({ block: 'center' });
        item.animate([{ outline: '2px solid currentColor' }, { outline: '2px solid transparent' }], 1700);
      });
      const item = element('p', `${row.state === 'open' ? '待处理' : '完成'} · ${members.get(row.assigneeId) ?? row.assigneeId} · ${row.summary} `);
      item.append(jump);
      existing.append(item);
    }
  }
  const box = section(dialog, '线程交接清单', [
    element('p', '清单保存在当前桌面账号中，与原线程回复对应。'),
    label('原回复', options), label('处理人', assignees), label('交接内容', description), label('状态', state),
    operation('保存交接事项', output, async (status) => {
      saveHandoverItem(localStorage, context, {
        assigneeId: assignees.value, messageId: options.value, summary: description.value, state: state.value,
      });
      render();
      status.textContent = `已保存到原回复 ${options.value}。`;
    }), output, existing,
  ]);
  box.addEventListener('toggle', async () => {
    if (!box.open || options.options.length) return;
    if (!context.threadId) { output.textContent = '请先打开一条消息的线程。'; return; }
    try {
      const { messages } = await api(context, 'chat.getThreadMessages', { tmid: context.threadId });
      const replies = messages.filter(item => item.rid === context.roomId && item.tmid === context.threadId);
      options.replaceChildren(...replies.map(item => element('option', item.msg?.slice(0, 70) || item._id, { value: item._id })));
      members.clear();
      for (const reply of replies) if (reply.u?._id) members.set(reply.u._id, reply.u.username ?? reply.u._id);
      if (!members.has(context.userId)) members.set(context.userId, '我');
      assignees.replaceChildren(...[...members].map(([id, name]) => element('option', name, { value: id })));
      render();
    } catch (error) { output.textContent = error.message; }
  });
}

async function fileDigest(blob) {
  if (blob.size > maxManifestFile) throw new Error('离线清单每份文件上限为 16 MiB。可使用逐字节核验检查更大的单份附件。');
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
}

function manifest(dialog, context, available) {
  const manifestFile = fileInput('附件清单 JSON', { json: true });
  const inputs = fileInput('收到的离线附件，可多选', { multiple: true });
  const output = feedback();
  section(dialog, '离线归档完整性', [
    ...exportButtons('导出当前显示附件的清单', output, async (status, native) => {
      if (!available.size) throw new Error('当前频道页面未显示普通附件。');
      const {data: rows, name} = await saveJson(`rocket-chat-${context.name}-attachments.json`, async () => {
        const entries = [];
        const names = [...available.values()].map(file => file.name);
        for (const source of available.values()) {
          status.textContent = `正在核算第 ${entries.length + 1} 份附件。`;
          const response = await fileResponse(source);
          if (Number(response.headers.get('content-length')) > maxManifestFile) {
            await response.body.cancel().catch(() => {});
            throw new Error(`附件 ${source.name} 超过离线清单的 16 MiB 单份上限。`);
          }
          const downloaded = await manifestFileContent(response, source.name);
          const archiveName = names.filter(name => name === source.name).length > 1 ? `${source.id}-${source.name}` : source.name;
          entries.push({ messageId: source.messageId, fileId: source.id, archiveName, size: downloaded.size, sha256: await fileDigest(downloaded) });
        }
        return { format: 'rocket-chat-dopame-attachment-manifest', version: 1, roomId: context.roomId, entries };
      }, native);
      status.textContent = `已保存 ${rows.entries.length} 份附件的清单到 ${name}。离线文件按以下名称核对。`;
      appendList(status, rows.entries.map(row => row.archiveName));
    }),
    manifestFile.control, inputs.control,
    operation('核对完整性', output, async (status) => {
      const records = await readJson(manifestFile);
      const found = [];
      for (const file of inputs.files ?? []) found.push({ archiveName: file.name, size: file.size, sha256: await fileDigest(file) });
      const report = checkArchiveAttachments(records, found);
      status.textContent = report.complete ? '清单中的文件全部匹配。' : '存在缺失或不匹配的附件。';
      const notes = { match: '通过', missing: '缺失', mismatch: '摘要不符' };
      appendList(status, report.files.map(row => `${notes[row.state]}：${row.archiveName} · 消息 ${row.messageId} · 附件 ${row.fileId}`));
      if (report.unlisted.length) status.append(element('p', `清单外文件：${report.unlisted.join('、')}`));
    }), output,
  ]);
}

function display(anchor) {
  const context = contextFor(anchor);
  const files = availableAttachments();
  const dialog = element('dialog');
  dialog.setAttribute('aria-label', '频道工具');
  dialog.style.cssText = 'color: CanvasText; background: Canvas; border: 1px solid GrayText; border-radius: 8px; width: min(620px, 88vw); padding: 16px; overflow: auto';
  dialog.append(button('关闭', () => dialog.close()), element('h2', '频道工具'));
  snapshots(dialog, context);
  attachmentComparison(dialog, files);
  handover(dialog, context);
  manifest(dialog, context, files);
  void mongoSettings(dialog, context);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

async function mongoSettings(dialog, context) {
  try {
    const authorization = await fetch('/__dopame/mongo-settings-token', {
      cache: 'no-store', headers: sessionHeaders(context),
    });
    const access = await authorization.json();
    if (!dialog.isConnected || window.dopameAuthenticatedUser !== context.userId) return;
    const status = feedback();
    if (!authorization.ok) {
      status.textContent = access.message;
      dialog.append(status);
      return;
    }
    const address = element('input', '', { type: 'password', autocomplete: 'off', maxLength: 8192 });
    section(dialog, 'MongoDB 连接设置', [
      label('MongoDB 连接地址', address),
      operation('检查并保存连接地址', status, async () => {
        const mongoUrl = address.value.trim();
        if (!mongoUrl) throw new Error('请输入 MongoDB 连接地址。');
        const response = await fetch('/__dopame/mongo-connection', {
          method: 'POST',
          headers: { ...sessionHeaders(context), 'Content-Type': 'application/json', 'X-RocketChat-Setup': access.token },
          body: JSON.stringify({ mongoUrl }),
        });
        status.textContent = (await response.json()).message;
        if (response.ok) address.value = '';
      }),
      status,
    ]);
  } catch {
    if (!dialog.isConnected) return;
    const status = feedback();
    status.textContent = '暂时无法核对 MongoDB 设置权限，请重新打开频道工具。';
    dialog.append(status);
  }
}

function attach() {
  const anchor = document.querySelector('button[data-dopame-channel-id]');
  if (!anchor?.parentElement || anchor.parentElement.querySelector('[data-dopame-channel-tools]')) return;
  const trigger = button('频道工具', () => display(anchor));
  trigger.dataset.dopameChannelTools = '';
  anchor.parentElement.insertBefore(trigger, anchor);
}

let pending = 0;
new MutationObserver(() => {
  if (pending) return;
  pending = requestAnimationFrame(() => {
    pending = 0;
    attach();
  });
}).observe(document.body, { subtree: true, childList: true });
attach();
