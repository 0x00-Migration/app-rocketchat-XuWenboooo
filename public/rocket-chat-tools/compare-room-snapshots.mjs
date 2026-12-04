const snapshotFormat = 'rocket-chat-dopame-room-snapshot';

function indexMessages(snapshot) {
  const messages = new Map();
  for (const message of snapshot.messages) {
    if (typeof message?.id !== 'string' || !message.id || typeof message.text !== 'string' ||
        typeof message.authorId !== 'string' || !Number.isFinite(Date.parse(message.sentAt))) {
      throw new Error('The archive contains a message without a valid ID, author, text, or send time.');
    }
    if (messages.has(message.id)) throw new Error(`The archive repeats message ID ${message.id}.`);
    const attachments = message.attachments ?? [];
    if (!Array.isArray(attachments) || attachments.some(file => typeof file?.id !== 'string' || !file.id || typeof file.name !== 'string')) {
      throw new Error(`Message ${message.id} has an invalid attachment reference.`);
    }
    messages.set(message.id, {
      id: message.id, text: message.text, authorId: message.authorId,
      sentAt: new Date(message.sentAt).toISOString(), threadId: message.threadId ?? null,
      attachments: attachments.map(({ id, name }) => ({ id, name })).sort((left, right) => left.id.localeCompare(right.id)),
    });
  }
  return messages;
}

export function compareRoomSnapshots(previous, current) {
  for (const snapshot of [previous, current]) {
    if (snapshot?.format !== snapshotFormat || snapshot.version !== 1 || typeof snapshot.room?.id !== 'string' ||
        !snapshot.room.id || !Number.isFinite(Date.parse(snapshot.exportedAt)) || !Array.isArray(snapshot.messages)) {
      throw new Error('Use two Rocket.Chat Dopame room snapshots with message IDs.');
    }
  }
  if (previous.room.id !== current.room.id) throw new Error('The snapshots refer to different rooms.');
  if (Date.parse(previous.exportedAt) > Date.parse(current.exportedAt)) throw new Error('Choose the earlier snapshot first.');

  const before = indexMessages(previous);
  const after = indexMessages(current);
  const changed = [];
  const added = [];
  const missing = [];

  for (const [id, item] of after) {
    const old = before.get(id);
    if (!old) {
      added.push(item);
      continue;
    }
    const fields = ['text', 'authorId', 'sentAt', 'threadId', 'attachments']
      .filter(key => JSON.stringify(old[key]) !== JSON.stringify(item[key]));
    if (fields.length) changed.push({ id, fields, before: old, after: item });
  }
  for (const [id, item] of before) {
    if (!after.has(id)) missing.push(item);
  }

  return {
    room: current.room, previousExportedAt: previous.exportedAt, currentExportedAt: current.exportedAt,
    changed, added, missing,
  };
}
