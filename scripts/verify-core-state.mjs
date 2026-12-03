import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { MongoClient } from 'mongodb';
import { defaultMongoUrl, parseMongoUrl } from '../backend/mongo.mjs';

const readJson = (path) => readFile(path, 'utf8').then(JSON.parse);
const sha256 = async (path) => {
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(path)) digest.update(bytes);
  return digest.digest('hex');
};

async function readMessage(messages, { id, text }, roomId, authorId, label) {
  assert.ok(id && text, `${label} needs the message ID and test text.`);
  const matched = await messages.find({ msg: text }, {
    projection: { rid: 1, msg: 1, 'u._id': 1, tmid: 1, reactions: 1, ts: 1 },
  }).limit(2).toArray();
  assert.equal(matched.length, 1, `${label} must appear exactly once.`);
  const [message] = matched;
  assert.equal(message._id, id, `${label} changed its message ID.`);
  assert.equal(message.rid, roomId, `${label} has the wrong room ID.`);
  assert.equal(message.u?._id, authorId, `${label} has the wrong author.`);
  return message;
}

async function verify(db, plan, sourcePath, savedPath) {
  const { admin, member, channel, direct, thread, reaction, attachment, siteName, themeAppearance } = plan;
  assert.ok(admin && member && admin.id !== member.id, 'Use two different Rocket.Chat accounts.');
  assert.match(plan.packageSha256, /^[a-f0-9]{64}$/i);
  assert.match(plan.imageSha256, /^[a-f0-9]{64}$/i);
  const users = db.collection('users');
  const rooms = db.collection('rocketchat_room');
  const messages = db.collection('rocketchat_message');
  const projection = { username: 1, roles: 1 };
  const [storedAdmin, storedMember, storedChannel, directRoom, savedSetting] = await Promise.all([
    users.findOne({ _id: admin.id }, { projection: { ...projection, 'settings.preferences.themeAppearence': 1 } }),
    users.findOne({ _id: member.id }, { projection }),
    rooms.findOne({ _id: channel.id }, { projection: { name: 1, t: 1 } }),
    rooms.findOne({ _id: direct.roomId }, { projection: { uids: 1, t: 1 } }),
    db.collection('rocketchat_settings').findOne({ _id: 'Site_Name' }, { projection: { value: 1 } }),
  ]);
  assert.equal(storedAdmin?.username, admin.username, 'The administrator username changed.');
  assert.ok(storedAdmin?.roles?.includes('admin'), 'The administrator role was not persisted.');
  assert.ok(['dark', 'light'].includes(themeAppearance), 'Switch the administrator from auto to a named theme.');
  assert.equal(storedAdmin.settings?.preferences?.themeAppearence, themeAppearance, 'The administrator theme was not persisted.');
  assert.equal(storedMember?.username, member.username, 'The member username changed.');
  assert.ok(storedMember?.roles?.includes('user') && !storedMember.roles.includes('admin'), 'Expected an ordinary member.');
  assert.equal(storedChannel?.name, channel.name, 'The public channel name changed.');
  assert.equal(storedChannel.t, 'c');
  assert.equal(directRoom?.t, 'd');
  assert.deepEqual(directRoom.uids.toSorted(), [admin.id, member.id].toSorted(), 'The DM room has unexpected participants.');
  assert.ok(typeof siteName === 'string' && siteName.length > 0, 'Record the modified workspace name.');
  assert.equal(savedSetting?.value, siteName, 'The workspace setting differs from the recorded page value.');

  const [firstDm, secondDm, parent, reply, fileMessage, upload] = await Promise.all([
    readMessage(messages, direct.fromAdmin, direct.roomId, admin.id, 'Administrator DM'),
    readMessage(messages, direct.fromMember, direct.roomId, member.id, 'Member DM'),
    readMessage(messages, thread.parent, channel.id, admin.id, 'Thread parent'),
    readMessage(messages, thread.reply, channel.id, member.id, 'Thread reply'),
    messages.findOne({ _id: attachment.messageId }, { projection: { rid: 1, 'u._id': 1, files: 1, file: 1 } }),
    db.collection('rocketchat_uploads').findOne({ _id: attachment.fileId }, { projection: { name: 1, size: 1, rid: 1, userId: 1, _hidden: 1 } }),
  ]);
  assert.ok(!parent.tmid && reply.tmid === parent._id, 'The reply does not point at the recorded thread parent.');
  assert.equal(reaction.messageId, parent._id, 'The reaction was recorded against a different message.');
  assert.ok(parent.reactions?.[reaction.emoji]?.usernames?.includes(member.username), 'The selected member reaction is missing.');
  assert.equal(fileMessage?.rid, channel.id, 'The attachment message has the wrong channel.');
  assert.equal(fileMessage?.u?._id, admin.id, 'The attachment message has the wrong sender.');
  assert.ok((fileMessage.files ?? [fileMessage.file]).some(file => file?._id === attachment.fileId), 'The upload ID is missing from the message.');
  const [original, saved] = await Promise.all([realpath(sourcePath), realpath(savedPath)]);
  assert.notEqual(original, saved, 'Use the source file and the independently saved download.');
  assert.equal(basename(original), upload?.name, 'The upload has the wrong filename.');
  assert.equal(upload.rid, channel.id, 'The upload has the wrong channel.');
  assert.equal(upload.userId, admin.id, 'The upload has the wrong author.');
  assert.ok(upload._hidden !== true, 'The upload is still temporary.');
  assert.equal(upload.size, (await stat(original)).size, 'The recorded file size differs from the source.');
  const [sourceHash, savedHash] = await Promise.all([sha256(original), sha256(saved)]);
  assert.equal(sourceHash, savedHash, 'The desktop download differs from the original bytes.');

  return { admin: storedAdmin, member: storedMember, channel: storedChannel, direct: { room: directRoom, firstDm, secondDm },
    thread: { parent, reply }, reaction, attachment: { message: fileMessage, upload, sourceHash, savedHash }, siteName, themeAppearance };
}

const [, , resultPath, sourcePath, savedPath, connectionPath] = process.argv;
let client;
try {
  assert.ok(resultPath && sourcePath && savedPath,
    'Usage: node scripts/verify-core-state.mjs review.json source-file saved-file [connection.json]');
  const plan = await readJson(resultPath);
  const connection = connectionPath ? await readJson(connectionPath) : { mongoUrl: defaultMongoUrl };
  const { url } = parseMongoUrl(connection.mongoUrl);
  client = new MongoClient(url.href, { serverSelectionTimeoutMS: 5000, timeoutMS: 10000 });
  const result = await verify(client.db(), plan, sourcePath, savedPath);
  console.log(JSON.stringify({ packageSha256: plan.packageSha256, imageSha256: plan.imageSha256,
    checkedAt: new Date(), ...result }, null, 2));
} catch (error) {
  if (error instanceof assert.AssertionError) console.error(error.message);
  else console.error(`Rocket.Chat core readback failed (${error.name}).`);
  process.exitCode = 1;
} finally {
  await client?.close().catch(() => {});
}
