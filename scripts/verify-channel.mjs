import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { MongoClient } from 'mongodb';
import { defaultMongoUrl, parseMongoUrl } from '../backend/mongo.mjs';

function requireAt(stage, condition, message) {
  if (!condition) throw new Error(`[${stage}] ${message}`);
}

const readJson = async path => JSON.parse(await readFile(path, 'utf-8'));

async function prepare(path) {
  const id = `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomBytes(4).toString('hex')}`;
  const plan = {
    runId: id,
    channelName: `rc-live-${id.toLowerCase()}`,
    channelPath: `/channel/rc-live-${id.toLowerCase()}`,
    texts: [`RC-LIVE-${id}-A`, `RC-LIVE-${id}-B`],
    packageSha256: null,
    imageSha256: null,
    nativeWindows: { A: null, B: null },
    windows: { A: null, B: null },
    exit: null,
    reopened: null,
  };
  await writeFile(path, JSON.stringify(plan, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(plan, null, 2));
}

function checkWindows(plan) {
  const { A, B } = plan.windows ?? {};
  for (const [name, trace] of [['A', A], ['B', B]]) {
    const start = trace?.started;
    const end = trace?.current;
    requireAt('route', start?.path === plan.channelPath && end?.path === plan.channelPath, `${name} did not stay on ${plan.channelPath}.`);
    requireAt('login', start?.userId && start.userId === end?.userId, `${name} did not retain an authenticated user ID.`);
    requireAt('channel-id', start?.roomId && start.roomId === end?.roomId, `${name} did not retain a resolved channel ID.`);
    requireAt('subscription', start?.connection === 'connected' && start.streamReady === true &&
      end?.connection === 'connected' && end.streamReady === true, `${name} did not show an acknowledged channel subscription.`);
    requireAt('page', start?.pageId && start.pageId === end?.pageId, `${name} did not retain the same page instance.`);
  }
  const native = plan.nativeWindows;
  requireAt('window', [native?.A, native?.B].every(id => typeof id === 'string' && /^w[0-9]+$/.test(id)) &&
    native.A !== native.B && A.started.pageId !== B.started.pageId, 'Expected two distinct native window IDs and page instances.');
  requireAt('login', A.started.userId === B.started.userId, 'Window B restored a different login.');
  requireAt('channel-id', A.started.roomId === B.started.roomId, 'The windows resolved to different channels.');
  return { A, B, roomId: A.started.roomId };
}

function requireTime(stage, value) {
  const at = Date.parse(value);
  requireAt(stage, Number.isFinite(at), 'Missing or invalid timestamp.');
  return at;
}

async function readStored(client, markers) {
  return client.db().collection('rocketchat_message')
    .find({ msg: { $in: markers } }).project({ _id: 1, rid: 1, msg: 1, 'u._id': 1, ts: 1 }).limit(12).toArray();
}

async function verify(path, connectionPath, mode) {
  const plan = await readJson(path);
  requireAt('test-data', Array.isArray(plan.texts) && plan.texts.length === 2 &&
    new Set(plan.texts).size === 2 && plan.texts.every(text => typeof text === 'string' && text.startsWith('RC-LIVE-')),
    'Use the two unique texts generated for this run.');
  if (mode !== '--diagnose') {
    requireAt('provenance', [plan.packageSha256, plan.imageSha256].every(hash => /^[a-f0-9]{64}$/i.test(hash)),
      'Record the package and guest image SHA-256 before verifying this run.');
  }
  const live = mode === '--diagnose' ? null : checkWindows(plan);
  const { mongoUrl } = connectionPath ? await readJson(connectionPath) : { mongoUrl: defaultMongoUrl };
  const { url } = parseMongoUrl(mongoUrl);
  const client = new MongoClient(url.href, { serverSelectionTimeoutMS: 3000, timeoutMS: 5000 });
  try {
    let stored;
    try {
      stored = await readStored(client, plan.texts);
    } catch (error) {
      throw new Error(`[storage-connection] Could not read MongoDB records (${error.name}).`);
    }
    if (!live) {
      console.log(JSON.stringify({ runId: plan.runId, checkedAt: new Date(), stored }, null, 2));
      return;
    }
    const room = await client.db().collection('rocketchat_room')
      .findOne({ _id: live.roomId }, { projection: { name: 1, t: 1 } });
    requireAt('channel-id', room?.name === plan.channelName && room?.t === 'c',
      'The observed room ID did not resolve to the newly created public test channel.');
    const exchanges = [];
    for (const [index, from, to] of [[0, 'A', 'B'], [1, 'B', 'A']]) {
      const text = plan.texts[index];
      const matches = stored.filter(record => record.msg === text);
      requireAt('storage', matches.length === 1, `${from} had ${matches.length} server records for its marker, expected one.`);
      const [record] = matches;
      requireAt('storage', record.rid === room._id && record.u?._id === live[from].started.userId,
        `${from} stored the marker under a different room or author.`);
      const sends = live[from].sends?.filter(sent => sent.text === text) ?? [];
      requireAt('send', sends.length === 1, `${from} must record exactly one send of its own marker.`);
      if (sends[0].source === 'application-action') {
        requireAt('send', sends[0].id === record._id, `${from} issued a different message ID from the one stored.`);
      }
      const arriving = live[to].events?.find(event => event.id === record._id && event.text === text &&
        event.rid === room._id && event.author === record.u._id);
      requireAt('event', arriving, `${to} did not record the matching upstream room event for message ${record._id}.`);
      const shown = live[to].displayed?.find(display => display.id === record._id && display.text === text);
      requireAt('display', shown, `${to} did not display message ${record._id} on the original page.`);
      const sentAt = requireTime('send', sends[0].at);
      requireAt('timing', requireTime('event', arriving.at) >= sentAt && requireTime('display', shown.at) >= sentAt,
        `${to} captured the marker before the send in this run.`);
      exchanges.push({
        from,
        to,
        sentAt: sends[0].at,
        source: sends[0].source ?? 'composer',
        eventAt: arriving.at,
        displayedAt: shown.at,
        serverRecordCount: matches.length,
        message: record,
      });
    }
    requireAt('timing', Date.parse(exchanges[1].sentAt) >= Date.parse(exchanges[0].displayedAt),
      'Window B must reply after seeing Window A’s message.');

    if (mode === '--after-reopen') {
      requireAt('exit', plan.exit?.remainingAppWindows === 0 && plan.exit.at, 'Record the desktop window list after fully exiting Rocket.Chat.');
      requireAt('exit', requireTime('exit', plan.exit.at) >= Date.parse(exchanges[1].displayedAt),
        'Full app exit must occur after the last message appeared.');
      requireAt('reopen', requireTime('reopen', plan.reopened?.capturedAt) >= Date.parse(plan.exit.at),
        'The reopened page capture must follow the full exit.');
      const reopened = plan.reopened?.current;
      requireAt('reopen', reopened?.path === plan.channelPath && reopened?.roomId === room._id && reopened?.userId === live.A.started.userId &&
        reopened?.pageId && ![live.A.current.pageId, live.B.current.pageId].includes(reopened.pageId),
        'Open the channel in a new app page after all prior windows have exited.');
      requireAt('reopen', plan.reopened.history?.length === 2 && exchanges.every(({ message }) =>
        plan.reopened.history.some(item => item.id === message._id && item.text === message.msg)),
        'Both persisted messages must have the same IDs and text in the new page.');
    }
    console.log(JSON.stringify({
      core: '建频道、双窗实时聊天',
      phase: mode === '--after-reopen' ? 'live-and-reopen' : 'live',
      runId: plan.runId,
      packageSha256: plan.packageSha256,
      imageSha256: plan.imageSha256,
      checkedAt: new Date(),
      room,
      nativeWindows: plan.nativeWindows,
      windows: { A: live.A.started, B: live.B.started },
      exchanges,
      ...(mode === '--after-reopen' ? {
        exit: plan.exit,
        reopened: { current: plan.reopened.current, history: plan.reopened.history, capturedAt: plan.reopened.capturedAt },
      } : {}),
    }, null, 2));
  } finally {
    await client.close().catch(() => {});
  }
}

const args = process.argv.slice(2);
try {
  if (args[0] === '--prepare' && args.length === 2) {
    await prepare(args[1]);
  } else {
    const mode = args[0]?.startsWith('--') ? args.shift() : '--live';
    assert.ok(args[0] && args.length <= 2 && ['--live', '--after-reopen', '--diagnose'].includes(mode),
      'Usage: node scripts/verify-channel.mjs --prepare result.json | [--live|--after-reopen|--diagnose] result.json [connection.json]');
    await verify(args[0], args[1], mode);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message.replace(/mongodb(?:\+srv)?:\/\/[^\s'"]+/gi, '[MongoDB URI]') : 'Channel verification failed.');
  process.exitCode = 1;
}
