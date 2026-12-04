function contextPrefix({ userId, roomId, threadId }) {
  if (![userId, roomId, threadId].every(value => typeof value === 'string' && value)) {
    throw new Error('Open a thread while signed into the workspace.');
  }
  return 'rocket-chat-thread-handover:' + JSON.stringify([userId, roomId, threadId]) + ':';
}

export function saveHandoverItem(storage, context, item) {
  const prefix = contextPrefix(context);
  if (typeof item?.messageId !== 'string' || !item.messageId ||
      typeof item.assigneeId !== 'string' || !item.assigneeId ||
      typeof item.summary !== 'string' || !item.summary.trim() || !['open', 'resolved'].includes(item.state)) {
    throw new Error('Choose a reply, add a handover note, and select its owner and status.');
  }
  const record = {
    messageId: item.messageId, assigneeId: item.assigneeId,
    summary: item.summary.trim(), state: item.state, changedAt: new Date().toISOString(),
  };
  storage.setItem(prefix + item.messageId, JSON.stringify(record));
  return record;
}

export function readHandoverItems(storage, context) {
  const prefix = contextPrefix(context);
  const items = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix)) continue;
    const value = storage.getItem(key);
    if (value) items.push(JSON.parse(value));
  }
  return items.sort((left, right) => left.messageId.localeCompare(right.messageId));
}
