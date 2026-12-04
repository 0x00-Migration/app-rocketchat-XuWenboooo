import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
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
  'invalid-config': 'MongoDB 地址无效。请在应用数据目录的 connection.json 中填写数据库与副本集名称。',
  'database-unavailable': '无法连接 MongoDB。请启动 MongoDB 服务，并核对 connection.json 中的地址。',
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
const connections = new Set();
const profile = join(data, 'connection.json');
const installedData = process.env.HOME && join(process.env.HOME, '.local/share/acde/storage/app-rocketchat');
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
    status.textContent = state.message;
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
check();
`;

const lockBusy = 75;
const cleanStaleSocket = 'if [ -S "$UNIX_SOCKET_PATH" ] && [ ! -L "$UNIX_SOCKET_PATH" ]; then rm -- "$UNIX_SOCKET_PATH" || exit; fi; exec "$@"';

function startMeteor(mongoUrl, socketPath, socketDirectory, loader, lockPath) {
  // Leave space for the desktop webviews inside Dopame's per-app memory limit.
  const nodeArgs = ['--max-old-space-size=512', '--max-semi-space-size=8', meteorPath];
  const executable = loader ?? nodePath;
  const args = loader ? ['--library-path', nodeLibraries, nodePath, ...nodeArgs] : nodeArgs;
  // The descriptor stays locked across exec. Only the owner may remove a stale socket.
  const command = lockPath ? 'flock' : executable;
  const commandArgs = lockPath ? ['-xnF', '-E', String(lockBusy), lockPath, 'sh', '-c', cleanStaleSocket,
    'rocketchat-meteor', executable, ...args] : args;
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
    if (!stopping) {
      const redacted = diagnostic.replace(/mongodb(?:\+srv)?:\/\/[^\s'"<>]+/gi, '[MongoDB URI]').trim();
      console.error('Rocket.Chat service exited:', code ?? signal, redacted);
    }
    if (phase !== 'bundle-unavailable') phase = 'meteor-exited';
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
  while (!stopping) {
    let configuration;
    let result;
    try {
      const readProfile = path => readFile(path, 'utf-8').then(JSON.parse, error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      const values = await readProfile(profile) ?? (installedProfile && await readProfile(installedProfile));
      configuration = parseMongoUrl(values ? values.mongoUrl : defaultMongoUrl);
      result = await checkMongo(configuration);
    } catch {
      result = 'invalid-config';
    }
    if (stopping) return;
    if (result === 'ready') {
      phase = 'starting';
      const shared = installedData && await access(installedData, constants.W_OK).then(() => true, () => false);
      if (shared) {
        const directory = join(installedData, 'runtime');
        const socketPath = join(directory, 'meteor.sock');
        if (Buffer.byteLength(socketPath) < 108) {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await serveSharedMeteor(configuration.url.href, socketPath, join(directory, 'meteor.lock'), loader);
          return;
        }
      }
      const parent = process.env.ACDE_APP_SOCKETS;
      const socketDirectory = await mkdtemp(join(parent && Buffer.byteLength(parent) < 70 ? parent : tmpdir(), 'rc-'));
      const socketPath = join(socketDirectory, 'meteor.sock');
      if (stopping) {
        await cleanSocket(socketPath, socketDirectory);
        return;
      }
      startMeteor(configuration.url.href, socketPath, socketDirectory, loader);
      await waitForMeteor(socketPath);
      return;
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

async function serveSharedMeteor(mongoUrl, socketPath, lockPath, loader) {
  meteorStartedAt = Date.now();
  while (!stopping) {
    const bound = await canConnect(socketPath);
    if (stopping) return;
    if (bound && (upstream || await checkWorkspace(socketPath))) {
      upstream = { socketPath };
      phase = 'ready';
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

async function waitForMeteor(socketPath) {
  const start = Date.now();
  while (!stopping && meteor?.pid && meteor.exitCode === null) {
    if (await checkWorkspace(socketPath) && meteor?.exitCode === null && !stopping) {
      upstream = { socketPath };
      phase = 'ready';
      return;
    }
    if (Date.now() - start > 120000 && meteor) phase = 'meteor-slow';
    await sleep(1000);
  }
}

const proxy = createServer((incoming, outgoing) => {
  if (incoming.method === 'GET' && incoming.url === '/__dopame/status.js') {
    outgoing.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
    outgoing.end(bootStatusScript);
    return;
  }
  if (incoming.method === 'GET' && incoming.url === '/__dopame/ready') {
    outgoing.writeHead(upstream ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    outgoing.end(JSON.stringify({ state: upstream ? 'ready' : phase, message: messages[phase], startedAt: meteorStartedAt }));
    return;
  }
  if (!upstream) {
    outgoing.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    outgoing.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Rocket.Chat 服务状态</title>` +
      `<main><h1>Rocket.Chat</h1><p id="boot-status" role="status">${messages[phase]}</p>` +
      '<p id="boot-elapsed"></p><button id="boot-retry" type="button">重新检查</button></main>' +
      '<script src="/__dopame/status.js" defer></script>' +
      '<script src="/rocket-chat-tools/register.mjs" type="module"></script></html>');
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
