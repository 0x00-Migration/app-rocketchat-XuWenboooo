import { fs } from 'acde:fs';

export function copy(zh, en) {
  return (document.documentElement.lang || navigator.language).startsWith('zh') ? zh : en;
}

async function downloadsRoot(writable = false) {
  const root = (await fs.roots()).find(root =>
    (root.place === 'downloads' || root.source === 'downloads') &&
    (root.mode === 'writable' || (!writable && root.mode === 'read_only')));
  if (!root) {
    throw new Error(copy('请在系统文件权限中授权下载文件夹。', 'Allow access to Downloads in system file permissions.'));
  }
  return root;
}

function validDownloadName(name) {
  return name && name !== '.' && name !== '..' && !/[\\/\u0000-\u001f\u007f]/.test(name);
}

export async function listDownloadFiles(jsonOnly) {
  const root = await downloadsRoot();
  const { entries } = await fs.list(root.id);
  return entries.filter(entry => entry.kind === 'file' && validDownloadName(entry.name) &&
    (!jsonOnly || entry.name.toLowerCase().endsWith('.json')))
    .map(entry => entry.name).sort((left, right) => left.localeCompare(right));
}

export async function openDownloadFile(name) {
  if (!validDownloadName(name)) throw new Error('请选择下载文件夹中的文件。');
  const root = await downloadsRoot();
  const info = await fs.stat(root.id, name);
  if (info.kind !== 'file') throw new Error('请选择普通文件。');

  function stream() {
    let offset = 0;
    return new ReadableStream({
      async pull(controller) {
        if (offset >= info.size) {
          controller.close();
          return;
        }
        const size = Math.min(1024 * 1024, info.size - offset);
        const { data } = await fs.readRange(root.id, name, offset, size, { ifVersion: info.version });
        if (data.length !== size) throw new Error('读取时文件发生变化，请重新选择。');
        controller.enqueue(data);
        offset += size;
      },
    });
  }

  return {
    name, size: info.size, stream,
    text: () => new Response(stream()).text(),
    arrayBuffer: () => new Response(stream()).arrayBuffer(),
  };
}

export async function saveDownloadJson(name, data) {
  if (!validDownloadName(name)) throw new Error('文件名无效。');
  const root = await downloadsRoot(true);
  const bytes = new TextEncoder().encode(JSON.stringify(data, null, 2) + '\n');
  const { id } = await fs.openWrite(root.id, name, { create: 'new' });
  try {
    for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
      await fs.writeChunk(id, offset, bytes.subarray(offset, offset + 1024 * 1024));
    }
    return (await fs.commitWrite(id)).name;
  } catch (error) {
    await fs.abortWrite(id).catch(() => {});
    throw error;
  }
}

function fileDialog(title, label, value = '') {
  const dialog = document.createElement('dialog');
  Object.assign(dialog.style, {
    color: 'CanvasText', background: 'Canvas', padding: '1.25rem',
    border: '1px solid GrayText', borderRadius: '.4rem', width: 'min(28rem, calc(100% - 3rem))',
  });
  const id = crypto.randomUUID();
  const heading = document.createElement('h2');
  heading.id = id;
  heading.textContent = title;
  dialog.setAttribute('aria-labelledby', id);

  const field = document.createElement('label');
  field.textContent = label;
  const input = document.createElement('input');
  Object.assign(input.style, { display: 'block', marginBlock: '.4rem', width: '100%' });
  input.value = value;
  input.autofocus = true;
  field.append(input);

  const feedback = document.createElement('div');
  feedback.setAttribute('role', 'status');
  feedback.style.overflowWrap = 'anywhere';
  const footer = document.createElement('div');
  Object.assign(footer.style, { display: 'flex', flexWrap: 'wrap', gap: '.5rem', marginTop: '.75rem' });
  dialog.append(heading, field, feedback, footer);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  return { dialog, input, feedback, footer };
}

function button(label, onClick) {
  const control = document.createElement('button');
  control.type = 'button';
  control.textContent = label;
  control.addEventListener('click', onClick);
  return control;
}

export function pickFromDownloads(maximumBytes) {
  const { dialog, input, feedback, footer } = fileDialog(
    copy('从下载文件夹上传', 'Upload from Downloads'),
    copy('下载文件夹内的相对路径', 'File path in Downloads'),
  );
  const fileLabel = document.createElement('label');
  fileLabel.textContent = copy('下载文件夹中的文件', 'Files in Downloads');
  const listing = document.createElement('select');
  listing.style.display = 'block';
  listing.add(new Option(copy('选择文件或填写路径', 'Choose a file or enter its path'), ''));
  listing.addEventListener('change', () => { if (listing.value) input.value = listing.value; });
  fileLabel.append(listing);
  input.parentElement.before(fileLabel);
  let working = false;
  void downloadsRoot().then(root => fs.list(root.id))
    .then(({ entries }) => {
      for (const entry of entries) {
        if (entry.kind === 'file') listing.add(new Option(entry.name, entry.name));
      }
    })
    .catch(error => { if (!working) feedback.textContent = error.message; });

  return new Promise(resolve => {
    let selection = null;
    const submit = button(copy('选择文件', 'Select file'), async () => {
      if (working) return;
      const path = input.value;
      if (!path || /[\\\u0000-\u001f\u007f]/.test(path) ||
          path.split('/').some(part => !part || part === '.' || part === '..')) {
        feedback.textContent = copy('请输入下载文件夹内的文件路径。', 'Enter a file path within Downloads.');
        return;
      }
      working = true;
      submit.disabled = true;
      input.disabled = true;
      listing.disabled = true;
      feedback.textContent = copy('正在读取文件。', 'Reading file.');
      try {
        const root = await downloadsRoot();
        const info = await fs.stat(root.id, path);
        if (info.kind !== 'file') throw new Error(copy('请选择普通文件。', 'Select a regular file.'));
        if (maximumBytes > 0 && info.size > maximumBytes) {
          throw new Error(copy('文件超过此工作区限制。', 'The file exceeds this workspace’s size limit.'));
        }
        const chunks = [];
        let offset = 0;
        while (offset < info.size && dialog.open) {
          const length = Math.min(1024 * 1024, info.size - offset);
          const { data } = await fs.readRange(root.id, path, offset, length, { ifVersion: info.version });
          if (data.length !== length) throw new Error(copy('读取时文件发生变化。', 'The file changed while being read.'));
          chunks.push(data);
          offset += data.length;
        }
        if (!dialog.open) return;
        selection = new File(chunks, info.name, { lastModified: info.modifiedMs });
        dialog.close();
      } catch (error) {
        feedback.textContent = error.message;
      } finally {
        working = false;
        submit.disabled = false;
        input.disabled = false;
        listing.disabled = false;
      }
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) submit.click();
    });
    footer.append(submit, button(copy('取消', 'Cancel'), () => dialog.close()));
    dialog.addEventListener('close', () => resolve(selection), { once: true });
    dialog.showModal();
  });
}

export function showAttachmentDestinations(url, name, pickNative) {
  const { dialog, input, feedback, footer } = fileDialog(
    copy('下载频道附件', 'Download channel attachment'), copy('另存文件名', 'Save filename'), name,
  );
  let controller;
  let saved = false;
  const save = button(copy('保存到下载文件夹', 'Save to Downloads'), async () => {
    if (controller || saved) return;
    const leaf = input.value;
    if (!leaf || leaf === '.' || leaf === '..' || /[\\/\u0000-\u001f\u007f]/.test(leaf)) {
      feedback.textContent = copy('请输入文件名。', 'Enter a filename.');
      return;
    }
    controller = new AbortController();
    const { signal } = controller;
    save.disabled = true;
    native.disabled = true;
    input.disabled = true;
    feedback.textContent = copy('正在下载。', 'Downloading.');
    let writer;
    let reader;
    try {
      const root = await downloadsRoot(true);
      const response = await fetch(url, { credentials: 'same-origin', signal });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      reader = response.body.getReader();
      ({ id: writer } = await fs.openWrite(root.id, leaf, { create: 'new' }));
      let offset = 0;
      for (;;) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) break;
        await fs.writeChunk(writer, offset, value);
        offset += value.length;
      }
      signal.throwIfAborted();
      const file = await fs.commitWrite(writer);
      writer = undefined;
      saved = true;
      feedback.textContent = copy(`已保存到${root.label}：${file.name}`, `Saved to ${root.label}: ${file.name}`);
      close.textContent = copy('关闭', 'Close');
      close.focus();
    } catch (error) {
      if (reader) await reader.cancel().catch(() => {});
      if (writer) await fs.abortWrite(writer).catch(() => {});
      feedback.textContent = error.code === 'EEXIST'
        ? copy('已有同名文件，请另取文件名。', 'A file already has that name. Choose another filename.')
        : error.message;
    } finally {
      reader?.releaseLock();
      controller = undefined;
      save.disabled = saved;
      native.disabled = saved;
      input.disabled = saved;
    }
  });
  const native = button(copy('选择其他保存位置', 'Choose another location'), () => {
    dialog.close();
    void pickNative(url, name);
  });
  footer.append(save);
  if (typeof window.showSaveFilePicker === 'function') footer.append(native);
  const close = button(copy('取消', 'Cancel'), () => dialog.close());
  footer.append(close);
  dialog.addEventListener('close', () => controller?.abort(), { once: true });
  dialog.showModal();
}
