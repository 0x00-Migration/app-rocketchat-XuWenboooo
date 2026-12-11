import { createServer, request } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, open, readFile, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkMongo, defaultMongoUrl, parseMongoUrl } from './backend/mongo.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const data = process.env.ACDE_APP_DATA;
if (!data) throw new Error('Rocket.Chat requires the Dopame application data directory.');
await mkdir(data, { recursive: true, mode: 0o700 });

const messages = {
  checking: '正在检查 MongoDB 连接。',
  'invalid-config': 'MongoDB 地址无效。请核对连接地址里的数据库名和副本集名称。',
  'database-unavailable': '无法连接 MongoDB。请启动 MongoDB 服务，或在下方检查连接地址。',
  'replica-unready': 'MongoDB 已响应，所配置的单节点副本集尚未就绪。请确认已初始化并选出 PRIMARY。',
  'database-permission': 'MongoDB 拒绝访问。请核对连接凭据以及此数据库的读写权限。',
  'change-stream-unavailable': '无法打开 MongoDB 变更流。请核对副本集状态和应用账号权限。',
  starting: 'MongoDB 已连接，正在准备 Rocket.Chat 工作区。',
  'bundle-unavailable': 'Rocket.Chat 安装不完整。请重新安装完整安装包。',
  'meteor-exited': 'Rocket.Chat 服务已退出。请关闭所有 Rocket.Chat 窗口后重新打开。',
  'meteor-slow': 'Rocket.Chat 仍在启动。请等候初始化完成，再试一次。',
  ready: 'Rocket.Chat 已就绪。',
};
let phase = 'checking';
let meteorStartedAt = null;
let meteor = null;
let upstream = null;
let stopping = false;
let updatingConnection = false;
let connectionVersion = 0;
let endpointType = null;
let mongoProfileLock;
let sharedStorage = false;
let mongoSetupDirectory;
let initialMongoSetup = false;
let stoppingInitialMeteor = false;
const setupToken = randomBytes(32).toString('hex');
const mongoAdminRequired = '只有当前工作区管理员可以更改 MongoDB 连接地址。';
const mongoRecoveryRequired = '无法验证工作区管理员。请恢复当前 MongoDB 服务，再登录修改连接地址。';
const connections = new Set();
const profile = join(data, 'connection.json');
const storage = process.env.ACDE_STORAGE ||
  (process.env.XDG_DATA_HOME && join(process.env.XDG_DATA_HOME, 'acde/storage')) ||
  (process.env.HOME && join(process.env.HOME, '.local/share/acde/storage'));
const installedData = storage && join(storage, 'app-rocketchat');
const installedProfile = installedData && join(installedData, 'connection.json');
const nodePath = join(here, 'node/bin/node');
const nodeLibraries = join(here, 'node/lib');
const nodeLoader = join(nodeLibraries, 'ld-linux-x86-64.so.2');
const meteorPath = join(here, 'meteor/main.js');
const bootStatusScript = `
const panel = document.querySelector('main');
const status = document.getElementById('boot-status');
const elapsed = document.getElementById('boot-elapsed');
const retry = document.getElementById('boot-retry');
const setup = document.getElementById('mongo-setup');
const setupResult = document.getElementById('mongo-result');
const address = document.getElementById('mongo-address');
const connectionKind = document.getElementById('connection-kind');
let timer;

async function showWorkspace() {
  const page = await fetch(location.pathname + location.search, { cache: 'no-store', redirect: 'error' });
  if (!page.ok || !page.headers.get('content-type')?.includes('text/html')) throw new Error('Workspace page is unavailable');
  const parsed = new DOMParser().parseFromString(await page.text(), 'text/html');
  const policy = page.headers.get('content-security-policy');
  const scripts = Array.from(parsed.scripts, script => {
    const marker = parsed.createComment('Rocket.Chat script');
    script.replaceWith(marker);
    return { script, marker };
  });
  if (policy) {
    const tag = parsed.createElement('meta');
    tag.httpEquiv = 'Content-Security-Policy';
    tag.content = policy;
    parsed.head.prepend(tag);
  }

  // A top-level reload discards the backend on the official Dopame image.
  for (const name of document.documentElement.getAttributeNames()) document.documentElement.removeAttribute(name);
  for (const { name, value } of parsed.documentElement.attributes) document.documentElement.setAttribute(name, value);
  document.head.replaceChildren(...parsed.head.childNodes);
  document.body.replaceChildren(...parsed.body.childNodes);
  for (const { script, marker } of scripts) {
    const active = document.createElement('script');
    for (const { name, value } of script.attributes) active.setAttribute(name, value);
    active.textContent = script.textContent;
    if (active.hasAttribute('src') || active.type === 'module') {
      await new Promise((resolve, reject) => {
        active.addEventListener('load', resolve, { once: true });
        active.addEventListener('error', reject, { once: true });
        marker.replaceWith(active);
      });
    } else {
      marker.replaceWith(active);
    }
  }
}

async function check() {
  clearTimeout(timer);
  retry.disabled = true;
  try {
    const response = await fetch('/__dopame/ready', { cache: 'no-store' });
    const state = await response.json();
    if (state.state === 'ready') {
      try {
        await showWorkspace();
      } catch {
        status.textContent = '无法载入 Rocket.Chat 工作区。请关闭应用后重新打开。';
        elapsed.textContent = '';
        document.body.replaceChildren(panel);
      }
      return;
    }
    setup.hidden = !state.canConfigure;
    status.textContent = state.state === 'database-unavailable' && !state.canConfigure
      ? '无法连接已配置的 MongoDB。请恢复现有 MongoDB 服务后重试。'
      : state.message;
    connectionKind.textContent = state.endpointType === 'unix' ? 'Unix socket' : state.endpointType === 'tcp' ? 'TCP' : '';
    const canShowElapsed = state.startedAt && ['starting', 'meteor-slow'].includes(state.state);
    elapsed.textContent = canShowElapsed
      ? '已等待 ' + Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000)) + ' 秒。'
      : '';
  } catch {
    status.textContent = '暂时无法读取 Rocket.Chat 的状态，正在重试。';
  }
  retry.disabled = false;
  timer = setTimeout(check, 2000);
}

retry.addEventListener('click', check);
for (const button of setup.querySelectorAll('[data-mongo-default]')) {
  button.addEventListener('click', () => { address.value = button.dataset.mongoDefault; });
}
setup.addEventListener('submit', async event => {
  event.preventDefault();
  const button = setup.querySelector('[type="submit"]');
  button.disabled = true;
  try {
    const authorization = await fetch('/__dopame/mongo-settings-token', { cache: 'no-store' });
    const access = await authorization.json();
    if (!authorization.ok) {
      setupResult.textContent = access.message;
      return;
    }
    const response = await fetch('/__dopame/mongo-connection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-RocketChat-Setup': access.token },
      body: JSON.stringify({ mongoUrl: address.value.trim() }),
    });
    setupResult.textContent = (await response.json()).message;
    if (response.ok) {
      address.value = '';
      void check();
    }
  } catch {
    setupResult.textContent = '未能保存连接地址，请重试。';
  } finally {
    button.disabled = false;
  }
});
check();
`;

const lockBusy = 75;
const cleanStaleSocket = 'if [ -S "$UNIX_SOCKET_PATH" ] && [ ! -L "$UNIX_SOCKET_PATH" ]; then rm -- "$UNIX_SOCKET_PATH" || exit; fi; ' +
  '(umask 077; printf "%s\\n" "$2" > "$1") || exit; shift 2; exec "$@"';
const profileIdentity = mongoUrl => createHash('sha256').update(mongoUrl).digest('hex');

async function defaultMongoEndpoints() {
  const sockets = new Set(['/tmp/mongodb-27017.sock',
    ...[installedData, data].filter(Boolean).map(directory => join(directory, 'mongodb-27017.sock'))]);
  const urls = [];
  for (const socket of sockets) {
    if (await stat(socket).then(file => file.isSocket(), () => false)) {
      urls.push('mongodb://' + encodeURIComponent(socket) + '/rocketchat?replicaSet=rs0&directConnection=true');
    }
  }
  return [...urls, defaultMongoUrl];
}

function mongoEndpointType(url) {
  return decodeURIComponent(url.hostname).startsWith('/') ? 'unix' : 'tcp';
}

async function findMongoConnection() {
  let outcome = { state: 'database-unavailable', configuration: null };
  for (const path of new Set([profile, installedProfile].filter(Boolean))) {
    let configuration;
    try {
      configuration = parseMongoUrl(JSON.parse(await readFile(path, 'utf8')).mongoUrl);
    } catch (error) {
      if (error.code !== 'ENOENT') outcome = { state: 'invalid-config', configuration: null };
      continue;
    }
    return { state: await checkMongo(configuration), configuration };
  }
  for (const value of await defaultMongoEndpoints()) {
    const configuration = parseMongoUrl(value);
    const state = await checkMongo(configuration);
    if (state === 'ready') return { state, configuration };
    if (outcome.state === 'database-unavailable') outcome = { state, configuration };
  }
  return outcome;
}

function sendJson(outgoing, status, value) {
  outgoing.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  outgoing.end(JSON.stringify(value));
}

async function pathExists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function markMongoWorkspace() {
  initialMongoSetup = false;
  await writeFile(join(mongoSetupDirectory, 'mongo-workspace-established'), '', { flag: 'wx', mode: 0o600 })
    .catch(error => { if (error.code !== 'EEXIST') throw error; });
}

async function bootstrapTargetChanged(mongoUrl, revision) {
  if (!initialMongoSetup || upstream) return false;
  if (revision !== connectionVersion) return true;
  for (const path of new Set([profile, installedProfile].filter(Boolean))) {
    try {
      return parseMongoUrl(JSON.parse(await readFile(path, 'utf8')).mongoUrl).url.href !== mongoUrl;
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
  }
  return false;
}

async function resetInitialMeteor() {
  const child = meteor;
  if (child) {
    stoppingInitialMeteor = true;
    await new Promise(resolve => {
      const deadline = setTimeout(() => child.kill('SIGKILL'), 8000);
      child.once('close', () => { clearTimeout(deadline); resolve(); });
      child.kill('SIGTERM');
    });
    stoppingInitialMeteor = false;
  }
  meteorStartedAt = null;
}

async function publishWorkspace(socketPath, mongoUrl, revision) {
  if (stopping || updatingConnection || await bootstrapTargetChanged(mongoUrl, revision)) return false;
  await markMongoWorkspace();
  if (stopping) return false;
  upstream = { socketPath };
  phase = 'ready';
  return true;
}

async function mongoSettingsAccess(incoming) {
  const active = upstream;
  if (!active) {
    return initialMongoSetup && !await pathExists(join(mongoSetupDirectory, 'mongo-workspace-established'))
      ? { mode: 'setup' }
      : { status: 503, message: mongoRecoveryRequired };
  }
  const userId = incoming.headers['x-user-id'];
  const authToken = incoming.headers['x-auth-token'];
  if (typeof userId !== 'string' || !userId || userId.length > 128 ||
      typeof authToken !== 'string' || !authToken || authToken.length > 1024) {
    return { status: 403, message: mongoAdminRequired };
  }
  // Ask the active Rocket.Chat instance to validate its own token and current role.
  const admin = await new Promise(resolve => {
    const check = request({
      socketPath: active.socketPath, path: '/api/v1/me',
      headers: { 'x-user-id': userId, 'x-auth-token': authToken },
      signal: AbortSignal.timeout(4000),
    }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        resolve(false);
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 131072) check.destroy();
      });
      response.on('error', () => resolve(false));
      response.on('end', () => {
        try {
          const me = JSON.parse(body);
          resolve(me.success === true && me._id === userId && me.active === true &&
            Array.isArray(me.roles) && me.roles.includes('admin'));
        } catch {
          resolve(false);
        }
      });
    });
    check.on('error', () => resolve(false));
    check.end();
  });
  return admin && upstream?.socketPath === active.socketPath
    ? { mode: 'admin' }
    : { status: 403, message: mongoAdminRequired };
}

function setProfileLock(mode, nonBlocking = false) {
  return new Promise((resolve, reject) => {
    const args = [mode, ...(nonBlocking ? ['-n'] : []), '3'];
    const child = spawn('flock', args, { stdio: ['ignore', 'ignore', 'ignore', mongoProfileLock.fd] });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0 || (nonBlocking && code === 1)) resolve(code === 0);
      else reject(new Error('Could not lock the Rocket.Chat connection profile.'));
    });
  });
}

async function holdMongoProfile() {
  if (installedData) {
    sharedStorage = await mkdir(installedData, { recursive: true, mode: 0o700 })
      .then(() => access(installedData, constants.W_OK)).then(() => true, () => false);
  }
  const directory = sharedStorage ? installedData : data;
  mongoSetupDirectory = directory;
  mongoProfileLock = await open(join(directory, 'mongo-settings.lock'), 'a', 0o600);
  // Every open backend holds the shared lock. Only the next backend after all of them exit can apply a saved switch.
  if (await setProfileLock('-x', true)) {
    for (const path of new Set([profile, installedProfile].filter(Boolean))) {
      await rename(path + '.next', path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }
  await setProfileLock('-s');
  const established = await pathExists(join(directory, 'mongo-workspace-established'));
  const pending = await pathExists(join(directory, 'mongo-initial-setup'));
  const existing = !pending && (await Promise.all([
    ...new Set([profile, installedProfile].filter(Boolean)), join(directory, 'runtime', 'meteor.lock'),
  ].map(pathExists))).some(Boolean);
  initialMongoSetup = !established && !existing;
  if (initialMongoSetup && !pending) {
    await writeFile(join(directory, 'mongo-initial-setup'), '', { mode: 0o600 });
  }
}

async function saveMongoConnection(incoming, outgoing) {
  if (incoming.headers['x-rocketchat-setup'] !== setupToken || incoming.headers['content-type'] !== 'application/json') {
    sendJson(outgoing, 403, { message: '请从 Rocket.Chat 的连接设置提交该地址。' });
    return;
  }
  let ownsUpdate = false;
  let temporary;
  try {
    const authorization = await mongoSettingsAccess(incoming);
    if (!authorization.mode) {
      sendJson(outgoing, authorization.status, { message: authorization.message });
      return;
    }
    if (stopping || updatingConnection) {
      sendJson(outgoing, 409, { message: '正在保存其他连接设置，请重试。' });
      return;
    }
    updatingConnection = ownsUpdate = true;
    let body = '';
    incoming.setEncoding('utf8');
    for await (const part of incoming) {
      body += part;
      if (body.length > 8192) {
        sendJson(outgoing, 400, { message: messages['invalid-config'] });
        return;
      }
    }
    let configuration;
    try {
      const { mongoUrl } = JSON.parse(body);
      if (typeof mongoUrl !== 'string') throw new TypeError('Expected an address');
      configuration = parseMongoUrl(mongoUrl);
    } catch {
      sendJson(outgoing, 400, { message: messages['invalid-config'] });
      return;
    }
    const state = await checkMongo(configuration);
    const currentAccess = await mongoSettingsAccess(incoming);
    if (currentAccess.mode !== authorization.mode) {
      sendJson(outgoing, currentAccess.status ?? 403, { message: currentAccess.message ?? mongoAdminRequired });
      return;
    }
    if (state !== 'ready' && currentAccess.mode === 'admin') {
      sendJson(outgoing, 422, { message: messages[state] });
      return;
    }
    const activeProfile = await access(profile, constants.F_OK).then(() => true, () => false);
    const target = !activeProfile && sharedStorage ? installedProfile : profile;
    const destination = currentAccess.mode === 'setup' ? target : target + '.next';
    temporary = join(dirname(target), '.mongo-connection-' + randomBytes(12).toString('hex'));
    await writeFile(temporary, JSON.stringify({ mongoUrl: configuration.url.href }) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, destination);
    temporary = undefined;
    connectionVersion += 1;
    if (currentAccess.mode === 'setup') {
      if (state !== 'ready') phase = state;
      sendJson(outgoing, 200, { message: state === 'ready' ? '已保存连接地址，正在打开工作区。' : messages[state] });
    } else {
      sendJson(outgoing, 200, { message: '已核对并保存连接地址。关闭全部 Rocket.Chat 窗口后重开生效。' });
    }
  } catch {
    sendJson(outgoing, 500, { message: '未能保存连接地址，请检查应用数据目录。' });
  } finally {
    if (ownsUpdate) updatingConnection = false;
    if (temporary) await unlink(temporary).catch(() => {});
  }
}

function startMeteor(mongoUrl, socketPath, socketDirectory, loader, lockPath) {
  // Leave space for the desktop webviews inside Dopame's per-app memory limit.
  const nodeArgs = ['--max-old-space-size=512', '--max-semi-space-size=8', meteorPath];
  const executable = loader ?? nodePath;
  const args = loader ? ['--library-path', nodeLibraries, nodePath, ...nodeArgs] : nodeArgs;
  // The descriptor stays locked across exec. Only the owner may remove a stale socket.
  const command = lockPath ? 'flock' : executable;
  const commandArgs = lockPath ? ['-xnF', '-E', String(lockBusy), lockPath, 'sh', '-c', cleanStaleSocket,
    'rocketchat-meteor', lockPath + '.profile', profileIdentity(mongoUrl), executable, ...args] : args;
  const child = spawn(command, commandArgs, {
    cwd: join(here, 'meteor'),
    env: {
      ...process.env,
      ROOT_URL: 'http://acde.local',
      MONGO_URL: mongoUrl,
      METEOR_REACTIVITY_ORDER: 'changeStreams,oplog,polling',
      UNIX_SOCKET_PATH: socketPath,
      UNIX_SOCKET_PERMISSIONS: '600',
      NODE_ENV: 'production',
      MALLOC_ARENA_MAX: '2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  meteor = child;
  meteorStartedAt ??= Date.now();
  let diagnostic = '';
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding('utf8');
    output.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-8192); });
  }
  phase = 'starting';
  child.once('error', error => {
    phase = 'bundle-unavailable';
    console.error('Rocket.Chat could not start its Node runtime:', error.code ?? error.name);
  });
  child.once('close', (code, signal) => {
    meteor = null;
    if (lockPath && code === lockBusy) return;
    if (!stopping && !stoppingInitialMeteor) {
      const redacted = diagnostic.replace(/mongodb(?:\+srv)?:\/\/[^\s'"<>]+/gi, '[MongoDB URI]').trim();
      console.error('Rocket.Chat service exited:', code ?? signal, redacted);
    }
    if (!stoppingInitialMeteor && phase !== 'bundle-unavailable') phase = 'meteor-exited';
    upstream = null;
    if (!lockPath) void cleanSocket(socketPath, socketDirectory);
  });
}

async function boot() {
  let loader;
  try {
    await Promise.all([access(nodePath, constants.X_OK), access(meteorPath, constants.R_OK)]);
    loader = await access(nodeLoader, constants.X_OK).then(() => nodeLoader, error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  } catch (error) {
    console.error('Rocket.Chat runtime file check failed:', error.code ?? error.name);
    phase = 'bundle-unavailable';
    return;
  }
  await holdMongoProfile();
  while (!stopping) {
    const revision = connectionVersion;
    const { state: result, configuration } = await findMongoConnection();
    if (stopping) return;
    if (updatingConnection || revision !== connectionVersion) {
      await sleep(200);
      continue;
    }
    endpointType = configuration ? mongoEndpointType(configuration.url) : null;
    if (result === 'ready') {
      phase = 'starting';
      const mongoUrl = configuration.url.href;
      if (sharedStorage) {
        const directory = join(installedData, 'runtime');
        const socketPath = join(directory, 'meteor.sock');
        if (Buffer.byteLength(socketPath) < 108) {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          if (await serveSharedMeteor(mongoUrl, socketPath, join(directory, 'meteor.lock'), loader, revision)) return;
          continue;
        }
      }
      const parent = process.env.ACDE_APP_SOCKETS;
      const socketDirectory = await mkdtemp(join(parent && Buffer.byteLength(parent) < 70 ? parent : tmpdir(), 'rc-'));
      const socketPath = join(socketDirectory, 'meteor.sock');
      if (stopping) {
        await cleanSocket(socketPath, socketDirectory);
        return;
      }
      startMeteor(mongoUrl, socketPath, socketDirectory, loader);
      if (await waitForMeteor(socketPath, mongoUrl, revision)) return;
      continue;
    }
    phase = result;
    await sleep(2000);
  }
}

function canConnect(socketPath) {
  return new Promise(resolve => {
    const connection = connect({ path: socketPath });
    connection.once('connect', () => { connection.destroy(); resolve(true); });
    connection.once('error', () => resolve(false));
    connection.setTimeout(1000, () => { connection.destroy(); resolve(false); });
  });
}

async function serveSharedMeteor(mongoUrl, socketPath, lockPath, loader, revision) {
  const expectedProfile = profileIdentity(mongoUrl);
  meteorStartedAt = Date.now();
  while (!stopping) {
    if (await bootstrapTargetChanged(mongoUrl, revision)) {
      await resetInitialMeteor();
      return false;
    }
    const bound = await canConnect(socketPath);
    if (stopping) return true;
    const correctProfile = bound && (upstream ||
      await readFile(lockPath + '.profile', 'utf8').then(contents => contents.trim() === expectedProfile, () => false));
    if (correctProfile && (upstream || await checkWorkspace(socketPath))) {
      if (!upstream) await publishWorkspace(socketPath, mongoUrl, revision);
    } else {
      if (upstream) {
        upstream = null;
        meteorStartedAt = Date.now();
      }
      // A window whose leader exits can start another server for the same workspace.
      if (phase !== 'meteor-exited' && phase !== 'bundle-unavailable') {
        if (!bound && !meteor) startMeteor(mongoUrl, socketPath, null, loader, lockPath);
        phase = Date.now() - meteorStartedAt >= 120000 ? 'meteor-slow' : 'starting';
      }
    }
    await sleep(1500);
  }
  return true;
}

function checkWorkspace(socketPath) {
  return new Promise(resolve => {
    const probe = request({ socketPath, path: '/api/v1/settings.public?count=1', signal: AbortSignal.timeout(2000) }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 16384) probe.destroy();
      });
      response.on('error', () => resolve(false));
      response.on('end', () => {
        try {
          const result = JSON.parse(body);
          resolve(response.statusCode === 200 && result.success === true &&
            Array.isArray(result.settings) && result.settings.length === 1);
        } catch {
          resolve(false);
        }
      });
    });
    probe.on('error', () => resolve(false));
    probe.end();
  });
}

async function cleanSocket(path, socketDirectory) {
  await unlink(path).catch(() => {});
  await rmdir(socketDirectory).catch(() => {});
}

async function waitForMeteor(socketPath, mongoUrl, revision) {
  const start = Date.now();
  while (!stopping) {
    if (await bootstrapTargetChanged(mongoUrl, revision)) {
      await resetInitialMeteor();
      return false;
    }
    if (!meteor?.pid && !initialMongoSetup) return true;
    if (meteor?.pid && await checkWorkspace(socketPath) && meteor?.exitCode === null &&
        await publishWorkspace(socketPath, mongoUrl, revision)) {
      return true;
    }
    if (Date.now() - start > 120000 && meteor) phase = 'meteor-slow';
    await sleep(1000);
  }
  return true;
}

function connectionPage(outgoing) {
  outgoing.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  outgoing.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Rocket.Chat 连接设置</title>' +
    '<main><h1>Rocket.Chat</h1><p id="boot-status" role="status">' + messages[phase] + '</p>' +
    '<p id="connection-kind"></p><p id="boot-elapsed"></p><button id="boot-retry" type="button">重新检查</button>' +
    '<form id="mongo-setup" hidden>' +
    '<p><label>MongoDB 连接地址 <input id="mongo-address" type="password" autocomplete="off" required maxlength="8192"></label></p>' +
    '<button type="button" data-mongo-default="mongodb://%2Ftmp%2Fmongodb-27017.sock/rocketchat?replicaSet=rs0&amp;directConnection=true">本机 Unix socket</button> ' +
    '<button type="button" data-mongo-default="' + defaultMongoUrl + '">本机 TCP</button> ' +
    '<button type="submit">保存并连接</button><p id="mongo-result" role="status"></p></form>' +
    '</main><script src="/__dopame/status.js" defer></script></html>');
}

const proxy = createServer((incoming, outgoing) => {
  if (incoming.method === 'GET' && incoming.url === '/__dopame/status.js') {
    outgoing.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
    outgoing.end(bootStatusScript);
    return;
  }
  if (incoming.method === 'GET' && incoming.url === '/__dopame/ready') {
    sendJson(outgoing, upstream ? 200 : 503, {
      state: upstream ? 'ready' : phase, message: messages[phase], startedAt: meteorStartedAt, endpointType,
      canConfigure: initialMongoSetup && !upstream,
    });
    return;
  }
  if (incoming.method === 'GET' && incoming.url === '/__dopame/mongo-settings-token') {
    void mongoSettingsAccess(incoming)
      .then(access => access.mode
        ? sendJson(outgoing, 200, { token: setupToken })
        : sendJson(outgoing, access.status, { message: access.message }))
      .catch(() => sendJson(outgoing, 503, { message: mongoRecoveryRequired }));
    return;
  }
  if (incoming.method === 'POST' && incoming.url === '/__dopame/mongo-connection') {
    void saveMongoConnection(incoming, outgoing);
    return;
  }
  if (!upstream) {
    connectionPage(outgoing);
    return;
  }
  const remote = request({ ...upstream, path: incoming.url, method: incoming.method, headers: incoming.headers }, result => {
    outgoing.writeHead(result.statusCode, result.headers);
    result.pipe(outgoing);
  });
  remote.on('error', () => {
    if (outgoing.headersSent) outgoing.destroy();
    else {
      outgoing.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
      outgoing.end('Rocket.Chat 本地连接已断开。');
    }
  });
  outgoing.on('close', () => remote.destroy());
  incoming.pipe(remote);
});

proxy.on('upgrade', (incoming, socket, head) => {
  if (!upstream) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    return;
  }
  const remote = connect({ path: upstream.socketPath });
  connections.add(socket);
  remote.once('connect', () => {
    const headers = [];
    for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
      headers.push(incoming.rawHeaders[index] + ': ' + incoming.rawHeaders[index + 1]);
    }
    remote.write(incoming.method + ' ' + incoming.url + ' HTTP/' + incoming.httpVersion + '\r\n' +
      headers.join('\r\n') + '\r\n\r\n');
    if (head.length) remote.write(head);
    remote.pipe(socket);
    socket.pipe(remote);
  });
  remote.on('error', () => socket.destroy());
  socket.on('close', () => { connections.delete(socket); remote.destroy(); });
  socket.on('error', () => remote.destroy());
});

function stop() {
  stopping = true;
  for (const connection of connections) connection.destroy();
  proxy.close();
  proxy.closeAllConnections();
  const child = meteor;
  if (child) {
    child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 8000);
    deadline.unref();
    child.once('close', () => clearTimeout(deadline));
  }
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
proxy.listen(Number(process.env.PORT || 3000), '127.0.0.1');
void boot().catch(error => {
  console.error('Rocket.Chat launcher failed:', error.code ?? error.name);
  phase = 'bundle-unavailable';
});
