async function readRemaining(reader, current, offset) {
  if (offset < current.length) return current.subarray(offset);
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return null;
    if (!(value instanceof Uint8Array)) throw new Error('The attachment must contain binary file data.');
    if (value.length) return value;
  }
}

export async function compareAttachmentStreams(reference, downloaded, signal) {
  const source = reference.getReader();
  const copy = downloaded.getReader();
  let sourceChunk = new Uint8Array();
  let copyChunk = new Uint8Array();
  let used = 0;
  let bytesCompared = 0;
  const abortRead = () => {
    void source.cancel(signal.reason).catch(() => {});
    void copy.cancel(signal.reason).catch(() => {});
  };
  signal?.addEventListener('abort', abortRead, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      [sourceChunk, copyChunk] = await Promise.all([
        readRemaining(source, sourceChunk, used), readRemaining(copy, copyChunk, used),
      ]);
      signal?.throwIfAborted();
      if (!sourceChunk || !copyChunk) {
        return sourceChunk === copyChunk ? { matches: true, bytesCompared }
          : { matches: false, bytesCompared, reason: 'length' };
      }
      used = Math.min(sourceChunk.length, copyChunk.length);
      for (let index = 0; index < used; index++) {
        if (sourceChunk[index] !== copyChunk[index]) {
          return { matches: false, bytesCompared: bytesCompared + index, reason: 'content' };
        }
      }
      bytesCompared += used;
    }
  } finally {
    signal?.removeEventListener('abort', abortRead);
    await Promise.all([source.cancel().catch(() => {}), copy.cancel().catch(() => {})]);
    source.releaseLock();
    copy.releaseLock();
  }
}
