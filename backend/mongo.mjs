import { MongoClient } from 'mongodb';

export const defaultMongoUrl = 'mongodb://127.0.0.1:27017/rocketchat?replicaSet=rs0&directConnection=true';

export function parseMongoUrl(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('Expected a MongoDB connection address.');
  }
  const url = new URL(value);
  const replicaSet = url.searchParams.get('replicaSet');
  const host = decodeURIComponent(url.hostname);
  if (url.protocol !== 'mongodb:' || !url.hostname || url.hostname.includes(',') ||
      !replicaSet || !/^\/[a-zA-Z0-9_-]+$/.test(url.pathname) || url.hash) {
    throw new Error('Expected a MongoDB single-node replica set URI and database name.');
  }
  if (host.includes('/') && (!host.startsWith('/') || !host.endsWith('.sock') || /[\u0000-\u001f\u007f]/.test(host))) {
    throw new Error('Expected an absolute MongoDB Unix socket path.');
  }
  // The site supplies a single node. Use the selected address even when hello advertises a different host.
  for (const key of [...url.searchParams.keys()]) {
    if (key.toLowerCase() === 'directconnection') url.searchParams.delete(key);
  }
  url.searchParams.set('directConnection', 'true');
  return { url, replicaSet };
}

export async function checkMongo({ url, replicaSet }) {
  // Connect directly for diagnosis so an uninitiated node can answer hello.
  const address = new URL(url);
  address.searchParams.delete('replicaSet');
  address.searchParams.set('directConnection', 'true');
  let client;
  let stream;
  try {
    client = new MongoClient(address.href, { serverSelectionTimeoutMS: 2000, timeoutMS: 3500 });
    const hello = await client.db('admin').command({ hello: 1 });
    if (hello.setName !== replicaSet || !hello.isWritablePrimary) return 'replica-unready';
    stream = client.db().collection('rocketchat_message').watch([], { maxAwaitTimeMS: 300 });
    await stream.tryNext();
    return 'ready';
  } catch (error) {
    if (error.code === 18 || error.code === 13) return 'database-permission';
    if (error.name === 'MongoParseError' || error.name === 'MongoInvalidArgumentError') return 'invalid-config';
    if (stream) return 'change-stream-unavailable';
    const servers = error.reason?.servers;
    if (servers && [...servers.values()].some(server => server.type === 'RSGhost' || server.setName)) {
      return 'replica-unready';
    }
    return 'database-unavailable';
  } finally {
    await stream?.close().catch(() => {});
    await client?.close().catch(() => {});
  }
}
