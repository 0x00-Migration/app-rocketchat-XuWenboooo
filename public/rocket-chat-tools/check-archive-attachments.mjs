const digestPattern = /^[a-f0-9]{64}$/i;

function validDigest(value) {
  return typeof value === 'string' && digestPattern.test(value);
}

export function checkArchiveAttachments(manifest, foundFiles) {
  if (manifest?.format !== 'rocket-chat-dopame-attachment-manifest' || manifest.version !== 1 ||
      typeof manifest.roomId !== 'string' || !manifest.roomId || !Array.isArray(manifest.entries)) {
    throw new Error('Choose a Rocket.Chat attachment manifest.');
  }
  const supplied = new Map();
  for (const file of foundFiles) {
    if (typeof file?.archiveName !== 'string' || !file.archiveName || !Number.isSafeInteger(file.size) ||
        file.size < 0 || !validDigest(file.sha256)) throw new Error('A selected file could not be identified or hashed.');
    if (supplied.has(file.archiveName)) throw new Error(`The selected files repeat ${file.archiveName}.`);
    supplied.set(file.archiveName, file);
  }

  const required = new Set();
  const results = manifest.entries.map(entry => {
    if (![entry?.messageId, entry?.fileId, entry?.archiveName].every(value => typeof value === 'string' && value) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0 || !validDigest(entry.sha256)) {
      throw new Error('The manifest contains an incomplete attachment reference.');
    }
    required.add(entry.archiveName);
    const file = supplied.get(entry.archiveName);
    let state = 'missing';
    if (file) {
      state = file.size === entry.size && file.sha256.toLowerCase() === entry.sha256.toLowerCase() ? 'match' : 'mismatch';
    }
    return { messageId: entry.messageId, fileId: entry.fileId, archiveName: entry.archiveName, state };
  });
  return {
    roomId: manifest.roomId,
    complete: results.every(result => result.state === 'match'),
    files: results,
    unlisted: [...supplied.keys()].filter(name => !required.has(name)),
  };
}
