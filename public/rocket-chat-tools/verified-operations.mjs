import { connectChannelActionViews } from './channel-action-views.mjs';

class ActionFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function required(value, pattern, field) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new ActionFailure('invalid-input', `请提供有效的${field}。`);
  }
  return value;
}

const recordId = /^[a-zA-Z0-9_-]{10,64}$/;
const usernamePattern = /^[a-zA-Z0-9_.-]{1,80}$/;
const pageId = /^[a-z0-9]{6,64}$/;
const textFilename = /^[a-zA-Z0-9_-]{1,75}\.txt$/;
const stopBeforeWrite = (signal) => {
  if (signal?.aborted) throw new ActionFailure('cancelled', '操作已取消，请求尚未提交。');
};

const progress = (call, value, text) => call.progress?.(value, text);

async function workspaceLogin(signal) {
  const meteor = window.Meteor ?? window.Package?.meteor?.Meteor;
  stopBeforeWrite(signal);
  if (typeof meteor?.loginWithPassword !== 'function') {
    throw new ActionFailure('login-not-ready', 'Rocket.Chat 的登录模块尚未就绪。');
  }
  if (meteor.status?.().status === 'offline') {
    const offline = () => new ActionFailure('workspace-window-inactive', 'Rocket.Chat 未能恢复连接。请打开工作区并确认连接后重试。');
    if (typeof meteor.reconnect !== 'function') throw offline();
    meteor.reconnect();
    const deadline = performance.now() + 6000;
    while (meteor.status().status !== 'connected') {
      stopBeforeWrite(signal);
      if (performance.now() >= deadline) throw offline();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  return meteor;
}

async function loginWithPassword(identifier, password, signal) {
  const meteor = await workspaceLogin(signal);
  stopBeforeWrite(signal);
  const timeout = AbortSignal.timeout(25_000);
  const waiting = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let interrupted;
  try {
    await new Promise((resolve, reject) => {
      interrupted = () => reject(new ActionFailure('login-result-unknown', '登录尚未返回结果，请先核对当前 Rocket.Chat 账号。'));
      waiting.addEventListener('abort', interrupted, { once: true });
      meteor.loginWithPassword(identifier, password, (error) => {
        if (error) reject(new ActionFailure('login-rejected', 'Rocket.Chat 登录失败，请检查测试账号、密码或两步验证提示。'));
        else resolve();
      });
    });
  } finally {
    waiting.removeEventListener('abort', interrupted);
  }
}

async function digest(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sendMessage(api, authorId, { roomId, text, messageId, parentId }) {
  const { message } = await api('chat.sendMessage', {
    body: { message: { _id: messageId, rid: roomId, msg: text, ...(parentId ? { tmid: parentId } : {}) } },
    changes: true,
  });
  if (message?._id !== messageId || message.rid !== roomId || message.u?._id !== authorId ||
      message.msg !== text || (parentId && message.tmid !== parentId)) {
    throw new ActionFailure('result-unknown', '服务端返回的消息与当前发送请求不一致。');
  }
  return { messageId, roomId, authorId, text, ...(parentId ? { parentId } : {}) };
}

async function readTextAttachment(response, limit) {
  if (!response.ok || !response.body) throw new ActionFailure('download-failed', '无法从 Rocket.Chat 读取该附件。');
  const chunks = [];
  const reader = response.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new ActionFailure('file-too-large', '文件超过文本附件动作的下载限制。');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export function rocketChatActionHandlers(currentSession, desktopBridge, fileSystem) {
  async function operate(call, action) {
    const session = currentSession();
    if (!session?.userId || !session?.authToken) {
      return { error: { code: 'sign-in-required', message: '请先在 Rocket.Chat 桌面中登录。' } };
    }

    async function api(path, { body, changes = false } = {}) {
      if (changes) stopBeforeWrite(call.signal);
      const form = body instanceof FormData;
      const timeout = AbortSignal.timeout(45_000);
      const signal = changes || !call.signal ? timeout : AbortSignal.any([timeout, call.signal]);
      let response;
      try {
        response = await fetch(`/api/v1/${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            'x-user-id': session.userId,
            'x-auth-token': session.authToken,
            ...(!form && body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: form || body === undefined ? body : JSON.stringify(body),
          credentials: 'same-origin',
          signal,
        });
      } catch {
        if (!changes) stopBeforeWrite(call.signal);
        throw new ActionFailure(changes ? 'result-unknown' : 'connection-failed', changes
          ? '服务器未返回结果，请先查看目标记录再重试。'
          : '无法连接 Rocket.Chat，请检查工作区状态。');
      }
      const result = await response.json().catch(() => null);
      if (response.status === 401) throw new ActionFailure('sign-in-required', '登录已失效，请在桌面重新登录。');
      if (response.status === 403) throw new ActionFailure('permission-denied', '当前账号没有执行此操作的权限。');
      if (response.status === 413 || result?.errorType === 'error-file-too-large') {
        throw new ActionFailure('file-too-large', '附件超过工作区配置的大小限制。');
      }
      if (!response.ok || result?.success !== true) {
        throw new ActionFailure(changes && response.status >= 500 ? 'result-unknown' : 'request-failed',
          `Rocket.Chat 返回 HTTP ${response.status}，请检查目标与权限。`);
      }
      return result;
    }

    try {
      return { ok: true, output: await action(api, session.userId) };
    } catch (error) {
      if (!(error instanceof ActionFailure)) {
        return { error: { code: 'unexpected-error', message: '请在 Rocket.Chat 查看目标记录后重试。' } };
      }
      return { error: { code: error.code, message: error.message } };
    }
  }

  const views = connectChannelActionViews((request) => operate({}, (api, authorId) => {
    if (request.userId !== authorId) throw new ActionFailure('wrong-session', '发送窗口的登录账号已变化。');
    return sendMessage(api, authorId, request);
  }));

  return {
    'initialize-local-admin': async ({ username, name, email, password, organizationName }, call) => {
      try {
        if (!/^\/setup-wizard(?:\/\d+)?$/.test(location.pathname)) {
          throw new ActionFailure('setup-not-available', '请在未初始化的首次管理员向导运行此动作。');
        }
        const owner = required(username, usernamePattern, '管理员用户名');
        if (['admin', 'all', 'here'].includes(owner.toLowerCase())) {
          throw new ActionFailure('invalid-input', '请使用非保留的管理员用户名。');
        }
        const address = required(email, /^[^\s@]+@[^\s@]+\.[^\s@]+$/, '管理员邮箱');
        const fullName = required(name, /^\S[^\r\n]{0,79}$/, '管理员全名');
        const organization = required(organizationName, /^\S[^\r\n]{0,79}$/, '组织名称');
        required(password, /^[\s\S]{8,128}$/, '测试密码');
        if (!currentSession()?.userId) {
          await workspaceLogin(call.signal);
          const status = await fetch('/api/v1/setupWizard.parameters', {
            signal: AbortSignal.timeout(6000),
            credentials: 'same-origin',
          });
          const wizardState = status.ok ? await status.json() : null;
          if (wizardState?.success !== true || !Array.isArray(wizardState.settings) ||
              wizardState.serverAlreadyRegistered || wizardState.settings.some(setting => setting._id === 'Organization_Name' && setting.value)) {
            throw new ActionFailure('setup-not-available', '服务端未确认可以执行首次本地初始化。');
          }
          stopBeforeWrite(call.signal);
          progress(call, 0.2, '正在按首次向导规则创建工作区管理员');
          let registration;
          try {
            const response = await fetch('/api/v1/users.register', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ username: owner, name: fullName, email: address, pass: password }),
              signal: AbortSignal.timeout(20_000),
            });
            registration = response.ok && (await response.json()).success === true;
          } catch {
            throw new ActionFailure('result-unknown', '注册未返回可核对结果，请从首次向导检查后再重试。');
          }
          if (!registration) throw new ActionFailure('registration-rejected', '首次注册未通过。请核对现有管理员以及用户名、邮箱和密码规则。');
          progress(call, 0.4, '管理员已建立，正在进入工作区');
          await loginWithPassword(address, password, call.signal);
        }
        return operate(call, async (api, adminId) => {
          const { user } = await api(`users.info?userId=${encodeURIComponent(adminId)}`);
          if (user?._id !== adminId || user.username !== owner || !user.roles?.includes('admin')) {
            throw new ActionFailure('not-admin', '该账号没有通过首次工作区管理员角色校验。');
          }
          if ((await api('settings/Show_Setup_Wizard')).value !== 'in_progress') {
            throw new ActionFailure('setup-not-available', '该工作区的首次向导当前不需要完成。');
          }
          progress(call, 0.65, '已确认管理员，正在保存本地工作区设置');
          for (const [setting, value] of [['Organization_Email', address], ['Organization_Name', organization], ['Show_Setup_Wizard', 'completed']]) {
            await api(`settings/${setting}`, { body: { value }, changes: true });
          }
          const { value: wizard } = await api('settings/Show_Setup_Wizard');
          if (wizard !== 'completed') throw new ActionFailure('result-unknown', '初始向导尚未读回完成状态。');
          progress(call, 1, '本地工作区已设置完成');
          return { adminId, username: owner, roles: user.roles, organizationName: organization, setup: wizard };
        });
      } catch (error) {
        if (error instanceof ActionFailure) return { error: { code: error.code, message: error.message } };
        return { error: { code: 'setup-interrupted', message: '管理员注册或登录中断，请打开向导检查工作区状态。' } };
      }
    },

    'sign-in-workspace': async ({ username, password }, call) => {
      try {
        const userName = required(username, usernamePattern, '工作区用户名');
        required(password, /^[\s\S]{1,128}$/, '密码');
        await loginWithPassword({ username: userName }, password, call.signal);
        return operate(call, async (api, userId) => {
          const { user } = await api(`users.info?userId=${encodeURIComponent(userId)}`);
          if (user?._id !== userId || user.username !== userName) {
            throw new ActionFailure('wrong-session', '当前桌面会话的用户与请求不一致。');
          }
          return { userId, username: user.username, roles: user.roles };
        });
      } catch (error) {
        if (error instanceof ActionFailure) return { error: { code: error.code, message: error.message } };
        return { error: { code: 'login-result-unknown', message: '登录中断，请先核对当前 Rocket.Chat 账号。' } };
      }
    },

    'create-public-channel': ({ name }, call) => operate(call, async (api) => {
      const channelName = required(name, /^[a-z0-9][a-z0-9-]{2,59}$/, '公开频道名称');
      progress(call, 0.2, `正在创建公开频道 ${channelName}`);
      const { channel } = await api('channels.create', { body: { name: channelName }, changes: true });
      if (channel?.name !== channelName || !channel._id) throw new ActionFailure('result-unknown', '返回的频道记录与请求不一致。');
      progress(call, 1, '频道已创建');
      return { channelId: channel._id, name: channel.name };
    }),

    'open-channel-window': ({ channelId }, call) => operate(call, async (api, userId) => {
      const roomId = required(channelId, recordId, '频道 ID');
      const { channel } = await api(`channels.info?roomId=${encodeURIComponent(roomId)}`);
      if (channel?._id !== roomId || !channel.name) throw new ActionFailure('unknown-channel', '未能确认目标公开频道。');
      stopBeforeWrite(call.signal);
      const desktop = desktopBridge();
      if (typeof desktop?.openChannel !== 'function') {
        throw new ActionFailure('window-bridge-unavailable', '桌面开窗模块尚未加载，请等待应用完全打开。');
      }
      const openId = crypto.randomUUID();
      progress(call, 0.2, '正在请求新的 Rocket.Chat 窗口');
      try {
        await desktop.openChannel({ type: 'c', name: channel.name }, openId);
      } catch (error) {
        console.warn('Rocket.Chat channel window request:', error?.name, error?.message);
        throw new ActionFailure('window-open-failed', '桌面未接受频道开窗请求，请核对 Rocket.Chat 的窗口状态。');
      }
      progress(call, 0.5, '窗口请求已接受，等待新页面登录与实时订阅');
      const ready = await views.wait({ kind: 'ready', roomId, userId, openId }, call.signal, 30_000);
      if (!ready) throw new ActionFailure('window-not-ready', '新窗口尚未确认同一账号和频道的实时订阅，继续发送前请核对窗口。');
      progress(call, 1, '频道窗口已登录并开始接收实时消息');
      return { ...ready, channelName: channel.name, streamReady: true };
    }),

    'send-channel-message': ({ channelId, fromPageId, toPageId, text, messageId }, call) => operate(call, async (_api, userId) => {
      const roomId = required(channelId, recordId, '频道 ID');
      const id = required(messageId, recordId, '去重消息 ID');
      const msg = required(text, /^\S[^\r\n]{0,3999}$/, '频道消息正文');
      const from = required(fromPageId, pageId, '发送页面 ID');
      const to = required(toPageId, pageId, '接收页面 ID');
      if (from === to) throw new ActionFailure('invalid-input', '请选择两个不同的频道页面。');
      const [publisher, peer] = await Promise.all([from, to].map(pageId =>
        views.wait({ kind: 'ready', pageId, roomId, userId }, call.signal, 2500)));
      if (!publisher || !peer || publisher.pageId === peer.pageId) {
        throw new ActionFailure('window-not-ready', '两个窗口必须是已登录并完成实时订阅的同一频道页面。');
      }
      stopBeforeWrite(call.signal);
      progress(call, 0.3, '两个原窗口已就绪，正在按指定窗口发送');
      const sent = await views.send({ pageId: from, roomId, userId, text: msg, messageId: id }, call.signal);
      if (!sent) throw new ActionFailure('result-unknown', '发送窗口没有响应，请按消息 ID 核对记录后再试。');
      if (sent.error) throw new ActionFailure(sent.error.code, sent.error.message);
      const received = await views.wait({ kind: 'received', pageId: to, roomId, userId, text: msg, messageId: id }, call.signal);
      if (received?.pageId !== peer.pageId) {
        throw new ActionFailure('delivery-unverified', `服务器已确认消息 ${id}，接收窗口未在原页面核对到实时事件与显示。`);
      }
      progress(call, 1, '对端原页面已收到并显示消息');
      return { ...sent.output, publisher, received };
    }),

    'create-workspace-member': ({ username, name, email, password }, call) => operate(call, async (api) => {
      const memberName = required(username, usernamePattern, '成员用户名');
      progress(call, 0.2, `正在建立普通成员 ${memberName}`);
      const { user } = await api('users.create', {
        body: { username: memberName, name, email, password, roles: ['user'], sendWelcomeEmail: false },
        changes: true,
      });
      if (user?.username !== memberName || !user._id || !user.roles?.includes('user') || user.roles.includes('admin')) {
        throw new ActionFailure('result-unknown', '服务端未确认该成员为普通用户。');
      }
      progress(call, 1, '普通成员已建立');
      return { userId: user._id, username: memberName, roles: user.roles };
    }),

    'send-direct-message': ({ recipient, text, messageId }, call) => operate(call, async (api, sender) => {
      const username = required(recipient, usernamePattern, '收件人用户名');
      const msg = required(text, /^\S[\s\S]{0,3999}$/, '私信内容');
      const id = required(messageId, recordId, '去重消息 ID');
      const { user } = await api(`users.info?username=${encodeURIComponent(username)}`);
      if (user?.username !== username || !user._id || user._id === sender) {
        throw new ActionFailure('unknown-recipient', '未能确认私信收件人，请使用对方在 Rocket.Chat 中的用户名。');
      }
      progress(call, 0.35, `正在确认与 ${username} 的会话`);
      const { room } = await api('im.create', { body: { username }, changes: true });
      if (!room?.rid) throw new ActionFailure('unknown-recipient', '未能定位到指定的私信会话。');
      await sendMessage(api, sender, { roomId: room.rid, messageId: id, text: msg });
      progress(call, 1, '私信已发送');
      return { messageId: id, roomId: room.rid, recipientId: user._id, senderId: sender };
    }),

    'send-thread-reply': ({ channelId, parentMessageId, text, messageId }, call) => operate(call, async (api, authorId) => {
      const roomId = required(channelId, recordId, '频道 ID');
      const parentId = required(parentMessageId, recordId, '讨论串父消息 ID');
      const id = required(messageId, recordId, '去重消息 ID');
      const msg = required(text, /^\S[\s\S]{0,3999}$/, '回复内容');
      const { message: parent } = await api(`chat.getMessage?msgId=${encodeURIComponent(parentId)}`);
      if (parent?._id !== parentId || parent.rid !== roomId || parent.tmid) {
        throw new ActionFailure('wrong-parent', '找不到该频道中指定的讨论串父消息。');
      }
      const reply = await sendMessage(api, authorId, { roomId, messageId: id, text: msg, parentId });
      progress(call, 1, '讨论串回复已发送');
      return reply;
    }),

    'add-message-reaction': ({ channelId, messageId, emoji }, call) => operate(call, async (api, actorId) => {
      const roomId = required(channelId, recordId, '频道 ID');
      const id = required(messageId, recordId, '回应消息 ID');
      const reaction = required(emoji, /^:[+a-zA-Z0-9_-]{1,50}:$/, '表情短码');
      const path = `chat.getMessage?msgId=${encodeURIComponent(id)}`;
      const { message } = await api(path);
      if (message?._id !== id || message.rid !== roomId) throw new ActionFailure('wrong-message', '指定消息不在该频道。');
      const { user } = await api(`users.info?userId=${encodeURIComponent(actorId)}`);
      await api('chat.react', { body: { messageId: id, emoji: reaction, shouldReact: true }, changes: true });
      const { message: updated } = await api(path);
      if (!user?.username || !updated?.reactions?.[reaction]?.usernames?.includes(user.username)) {
        throw new ActionFailure('result-unknown', '服务端尚未确认对指定消息的表情回应。');
      }
      progress(call, 1, '已读回指定消息的表情回应');
      return { messageId: id, roomId, emoji: reaction, actorId, username: user.username };
    }),

    'post-text-attachment': ({ channelId, name, text }, call) => operate(call, async (api, sender) => {
      const rid = required(channelId, recordId, '目标频道 ID');
      const filename = required(name, textFilename, '文本文件名');
      const content = required(text, /^[\s\S]{1,65536}$/, '文件内容');
      const { channel } = await api(`channels.info?roomId=${encodeURIComponent(rid)}`);
      if (channel?._id !== rid) throw new ActionFailure('unknown-channel', '未能确认目标公开频道。');
      const bytes = new TextEncoder().encode(content);
      const sha256 = await digest(bytes);
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: 'text/plain' }), filename);
      progress(call, 0.25, `正在上传 ${filename} 到 ${channel.name}`);
      const { file } = await api(`rooms.media/${rid}`, { body: form, changes: true });
      if (!file?._id) throw new ActionFailure('result-unknown', '上传未返回附件 ID。');
      if (call.signal?.aborted) throw new ActionFailure('cancelled', '附件上传已结束，此次操作已取消发布。');
      progress(call, 0.75, '上传完成，正在发布附件消息');
      const { message } = await api(`rooms.mediaConfirm/${rid}/${encodeURIComponent(file._id)}`, { body: {}, changes: true });
      if (message?.rid !== rid || message.u?._id !== sender || !message._id) {
        throw new ActionFailure('result-unknown', '发布返回的附件消息与目标频道不一致。');
      }
      progress(call, 1, '附件已发布');
      return { messageId: message._id, roomId: rid, attachmentId: file._id, name: filename, byteLength: bytes.length, sha256 };
    }),

    'download-text-attachment': ({ messageId, attachmentId, saveName }, call) => operate(call, async (api) => {
      const id = required(messageId, recordId, '附件消息 ID');
      const fileId = required(attachmentId, recordId, '附件 ID');
      const name = required(saveName, textFilename, '另存文件名');
      const { message } = await api(`chat.getMessage?msgId=${encodeURIComponent(id)}`);
      const file = (message?.files ?? [message?.file]).find(file => file?._id === fileId);
      if (message?._id !== id || !textFilename.test(file?.name)) {
        throw new ActionFailure('unknown-attachment', '该消息不含指定的文本附件。');
      }
      const fs = await fileSystem();
      const downloads = (await fs.roots()).find(root =>
        (root.place === 'downloads' || root.source === 'downloads') && root.mode === 'writable');
      if (!downloads) throw new ActionFailure('downloads-unavailable', '系统下载目录不可写。');
      progress(call, 0.3, `正在下载 ${file.name}`);
      const signal = call.signal ? AbortSignal.any([call.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
      const response = await fetch(`/file-upload/${fileId}/${encodeURIComponent(file.name)}`, { credentials: 'same-origin', signal });
      const bytes = await readTextAttachment(response, 262_144);
      stopBeforeWrite(call.signal);
      try {
        await fs.writeFile(downloads.id, name, bytes, { create: 'new' });
      } catch {
        throw new ActionFailure('save-failed', '无法另存附件，请检查下载目录或选一个未使用的文件名。');
      }
      progress(call, 1, '附件已写入系统下载目录');
      return { messageId: id, roomId: message.rid, attachmentId: fileId, saveName: name, byteLength: bytes.length, sha256: await digest(bytes) };
    }),
  };
}
