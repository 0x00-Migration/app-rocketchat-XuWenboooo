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
const stopBeforeWrite = (signal) => {
  if (signal?.aborted) throw new ActionFailure('cancelled', '操作已取消，请求尚未提交。');
};

const progress = (call, value, text) => call.progress?.(value, text);

export function rocketChatActionHandlers(currentSession) {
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

  return {
    'create-public-channel': ({ name }, call) => operate(call, async (api) => {
      const channelName = required(name, /^[a-z0-9][a-z0-9-]{2,59}$/, '公开频道名称');
      progress(call, 0.2, `正在创建公开频道 ${channelName}`);
      const { channel } = await api('channels.create', { body: { name: channelName }, changes: true });
      if (channel?.name !== channelName || !channel._id) throw new ActionFailure('result-unknown', '返回的频道记录与请求不一致。');
      progress(call, 1, '频道已创建');
      return { channelId: channel._id, name: channel.name };
    }),

    'send-direct-message': ({ recipient, text, messageId }, call) => operate(call, async (api, sender) => {
      const username = required(recipient, /^[a-zA-Z0-9_.-]{1,80}$/, '收件人用户名');
      const msg = required(text, /^\S[\s\S]{0,3999}$/, '私信内容');
      const id = required(messageId, recordId, '去重消息 ID');
      const { user } = await api(`users.info?username=${encodeURIComponent(username)}`);
      if (user?.username !== username || !user._id || user._id === sender) {
        throw new ActionFailure('unknown-recipient', '未能确认指定的私信收件人。');
      }
      progress(call, 0.35, `正在确认与 ${username} 的会话`);
      const { room } = await api('im.create', { body: { username }, changes: true });
      if (!room?.rid) throw new ActionFailure('unknown-recipient', '未能定位到指定的私信会话。');
      const { message } = await api('chat.sendMessage', {
        body: { message: { _id: id, rid: room.rid, msg } },
        changes: true,
      });
      if (message._id !== id || message.rid !== room.rid || message.u?._id !== sender || message.msg !== msg) {
        throw new ActionFailure('result-unknown', '服务端返回的消息与当前发送请求不一致。');
      }
      progress(call, 1, '私信已发送');
      return { messageId: message._id, roomId: room.rid, recipientId: user._id, senderId: sender };
    }),

    'post-text-attachment': ({ channelId, name, text }, call) => operate(call, async (api, sender) => {
      const rid = required(channelId, recordId, '目标频道 ID');
      const filename = required(name, /^[a-zA-Z0-9_-]{1,75}\.txt$/, '文本文件名');
      const content = required(text, /^[\s\S]{1,65536}$/, '文件内容');
      const { channel } = await api(`channels.info?roomId=${encodeURIComponent(rid)}`);
      if (channel?._id !== rid) throw new ActionFailure('unknown-channel', '未能确认目标公开频道。');
      const bytes = new TextEncoder().encode(content);
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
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
  };
}
