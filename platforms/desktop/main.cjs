'use strict';

// OpenDocs Desktop Electron 壳（Linux / Windows / macOS）
// 源自 Obsidian Web 的 MIT 桌面壳实现（见 LICENSE），按 OpenDocs 约定改造：
// - 默认加载公网 OpenDocs（https://opendocs.ai4everyone.top），可用 OPENDOCS_SERVER 或 --server 覆盖本地服务；本地保留静态服务与安全文件抽象；
// - 菜单选择同步文件夹，并通过 client/opendocs_sync.py 触发 sync / watch；
// - 仅依赖 Node 内置模块；Electron API 只在 Electron 运行时加载，
//   这样 node:test 可以直接 require 本文件测试纯逻辑与静态服务器。

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const DEFAULT_SERVER_URL = 'https://opendocs.ai4everyone.top';
const DEFAULT_SYNC_FOLDER_NAME = 'OpenDocs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
};

function mimeTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

// 将 URL 路径安全解析为 webRoot 内的绝对路径；越界/非法返回 null。
function resolveStaticPath(webRoot, requestUrl) {
  if (typeof requestUrl !== 'string' || !requestUrl.startsWith('/') || requestUrl.startsWith('//')) return null;
  const rawPath = requestUrl.split('#', 1)[0].split('?', 1)[0];
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  if (!decoded.startsWith('/')) return null;
  let segments;
  if (decoded === '/') {
    segments = ['index.html'];
  } else {
    segments = decoded.split('/').slice(1);
    for (const seg of segments) {
      if (seg === '' || seg === '.' || seg === '..' || seg.startsWith('.')) return null;
    }
  }
  const root = path.resolve(webRoot);
  const full = path.resolve(root, ...segments);
  const rel = path.relative(root, full);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return full;
}

function sendPlain(res, status, message) {
  const body = Buffer.from(message + '\n', 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function createStaticServer(webRoot) {
  const root = path.resolve(webRoot);
  const rootRealPromise = fsp.realpath(root).catch(() => root);

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendPlain(res, 405, 'Method Not Allowed');
        return;
      }
      const full = resolveStaticPath(root, req.url || '/');
      if (!full) {
        sendPlain(res, 404, 'Not Found');
        return;
      }
      let st;
      try {
        st = await fsp.lstat(full);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          sendPlain(res, 404, 'Not Found');
          return;
        }
        throw err;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        sendPlain(res, 404, 'Not Found');
        return;
      }
      const rootReal = await rootRealPromise;
      const real = await fsp.realpath(full);
      const rel = path.relative(rootReal, real);
      if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        sendPlain(res, 404, 'Not Found');
        return;
      }
      const headers = {
        'Content-Type': mimeTypeFor(full),
        'Content-Length': st.size,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      };
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(full);
      stream.on('error', () => {
        if (!res.headersSent) sendPlain(res, 500, 'Internal Server Error');
        else res.destroy();
      });
      stream.pipe(res);
    } catch {
      if (!res.headersSent) sendPlain(res, 500, 'Internal Server Error');
      else res.destroy();
    }
  });
  return server;
}

function startStaticServer(webRoot) {
  return new Promise((resolve, reject) => {
    const server = createStaticServer(webRoot);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        server,
        port,
        url: `http://127.0.0.1:${port}/`,
        close: () =>
          new Promise((res) => {
            server.close(() => res());
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 纯配置/命令构造逻辑（可直接被 node:test 引用）
// ---------------------------------------------------------------------------

function parseCliValue(argv, flag) {
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (arg === flag && typeof list[i + 1] === 'string' && list[i + 1].trim() !== '') {
      return list[i + 1];
    }
    if (typeof arg === 'string' && arg.startsWith(flag + '=')) {
      const val = arg.slice(flag.length + 1);
      if (val.trim() !== '') return val;
    }
  }
  return null;
}

function normalizeServerUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new Error('OpenDocs server URL 不能为空');
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`无效的 OpenDocs server URL: ${text}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('OpenDocs server URL 仅支持 http/https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('OpenDocs server URL 不允许内嵌凭据');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function resolveServerUrl(argv, env) {
  const fromArg = parseCliValue(argv || [], '--server');
  const fromEnv = env && typeof env.OPENDOCS_SERVER === 'string' ? env.OPENDOCS_SERVER.trim() : '';
  return normalizeServerUrl(fromArg || fromEnv || DEFAULT_SERVER_URL);
}

function resolveSyncRootOverride(argv, env) {
  const fromArg = parseCliValue(argv || [], '--sync-root');
  if (fromArg) return path.resolve(fromArg);
  if (env && typeof env.OPENDOCS_SYNC_ROOT === 'string' && env.OPENDOCS_SYNC_ROOT.trim() !== '') {
    return path.resolve(env.OPENDOCS_SYNC_ROOT.trim());
  }
  return null;
}

function buildSyncArgs({ serverUrl, root, mode = 'sync', interval = 2, stateDir = '' } = {}) {
  if (!root || typeof root !== 'string') throw new Error('同步文件夹不能为空');
  const args = [];
  if (serverUrl) args.push('--server', normalizeServerUrl(serverUrl));
  if (stateDir) args.push('--state-dir', stateDir);
  if (mode === 'sync') {
    args.push('sync', '--root', root);
  } else if (mode === 'watch') {
    const secs = Number(interval);
    args.push('watch', '--root', root, '--interval', String(Number.isFinite(secs) && secs > 0 ? secs : 2));
  } else {
    throw new Error(`不支持的同步模式: ${mode}`);
  }
  return args;
}

function resolveSyncScriptPath({ packaged = false, resourcesPath = '', moduleDir = __dirname } = {}) {
  if (packaged) return path.join(resourcesPath, 'client', 'opendocs_sync.py');
  return path.resolve(moduleDir, '..', '..', 'client', 'opendocs_sync.py');
}

function resolveSyncCwd({ packaged = false, resourcesPath = '', moduleDir = __dirname } = {}) {
  return packaged ? resourcesPath : path.resolve(moduleDir, '..', '..');
}

function resolveWebRootDir({ packaged = false, resourcesPath = '', moduleDir = __dirname } = {}) {
  if (packaged) return path.join(resourcesPath, 'web');
  return path.resolve(moduleDir, '..', '..', 'opendocs', 'web');
}

function resolvePythonBin({ packaged = false, resourcesPath = '', moduleDir = __dirname,
  platform = process.platform, env = process.env } = {}) {
  const override = env && typeof env.OPENDOCS_PYTHON === 'string' ? env.OPENDOCS_PYTHON.trim() : '';
  if (override) return override;
  if (platform === 'win32') {
    const bundled = packaged
      ? path.join(resourcesPath, 'python', 'python.exe')
      : path.resolve(moduleDir, 'vendor', 'python', 'python.exe');
    if (packaged || fs.existsSync(bundled)) return bundled;
  }
  return 'python3';
}

function resolveSyncStateDir({ env = process.env, userDataPath = '' } = {}) {
  const override = env && typeof env.OPENDOCS_STATE_DIR === 'string' ? env.OPENDOCS_STATE_DIR.trim() : '';
  if (override) return path.resolve(override);
  if (userDataPath) return path.join(userDataPath, 'sync');
  return '';
}

module.exports = {
  DEFAULT_SERVER_URL,
  MIME_TYPES,
  mimeTypeFor,
  resolveStaticPath,
  createStaticServer,
  startStaticServer,
  parseCliValue,
  normalizeServerUrl,
  resolveServerUrl,
  resolveSyncRootOverride,
  buildSyncArgs,
  resolveSyncScriptPath,
  resolveSyncCwd,
  resolveWebRootDir,
  resolvePythonBin,
  resolveSyncStateDir,
};

// ---------------------------------------------------------------------------
// Electron 运行时入口
// ---------------------------------------------------------------------------

if (process.versions && process.versions.electron) {
  const { app, BrowserWindow, Menu, dialog, ipcMain, shell, session } = require('electron');

  let serverUrl = DEFAULT_SERVER_URL;
  let appOrigin = '';
  let syncRoot = '';
  let syncStateDir = '';
  let vaultFs = null;
  let vaultApi = null;
  let mainWindow = null;
  let staticServer = null;
  let syncProcess = null;
  let watchRunning = false;
  let syncOutput = '';
  let lastSyncResult = null;

  function setSyncRoot(dir) {
    const resolved = path.resolve(dir);
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    syncRoot = resolved;
    vaultFs = vaultApi.createVaultFs(syncRoot);
  }

  function resolveDefaultSyncRoot() {
    const override = resolveSyncRootOverride(process.argv, process.env);
    if (override) return override;
    try {
      return path.join(app.getPath('documents'), DEFAULT_SYNC_FOLDER_NAME);
    } catch {
      return path.join(app.getPath('home'), 'Documents', DEFAULT_SYNC_FOLDER_NAME);
    }
  }

  function isAllowedOrigin(url) {
    if (!appOrigin || typeof url !== 'string' || !url) return false;
    try {
      return new URL(url).origin === appOrigin;
    } catch {
      return false;
    }
  }

  function formatIpcError(err) {
    const code = err && typeof err.code === 'string' ? err.code : '';
    const message = err && err.message ? err.message : String(err);
    const out = new Error(code && !message.startsWith(code) ? `${code}: ${message}` : message);
    if (code) out.code = code;
    return out;
  }

  function handleIpc(channel, fn) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (event.senderFrame && typeof event.senderFrame.url === 'string' && event.senderFrame.url) {
        if (!isAllowedOrigin(event.senderFrame.url)) {
          throw new Error('EACCES: 非法调用来源');
        }
      }
      try {
        return await fn(event, ...args);
      } catch (err) {
        throw formatIpcError(err);
      }
    });
  }

  function logLine(prefix, chunk) {
    const text = String(chunk || '').replace(/\s+$/, '');
    if (text) console.log(`${prefix} ${text}`);
    syncOutput = (syncOutput + String(chunk || '')).slice(-8192);
  }

  function syncSpawnOptions() {
    const cwd = resolveSyncCwd({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, moduleDir: __dirname });
    return {
      cwd,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    };
  }

  function pythonBin() {
    return resolvePythonBin({
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      moduleDir: __dirname,
      platform: process.platform,
      env: process.env,
    });
  }

  async function apiJson(pathname, { method = 'GET', token = '', body = null } = {}) {
    const base = serverUrl.endsWith('/') ? serverUrl : serverUrl + '/';
    const url = new URL(pathname.replace(/^\//, ''), base).toString();
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== null) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const err = new Error((data && (data.message || data.error)) || ('HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function writeSyncConfig(data) {
    if (!syncStateDir) throw new Error('同步状态目录未初始化');
    fs.mkdirSync(syncStateDir, { recursive: true, mode: 0o700 });
    const target = path.join(syncStateDir, 'config.json');
    const tmp = path.join(syncStateDir, `.config.json.tmp-${process.pid}-${Date.now()}`);
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmp, target);
    try { fs.chmodSync(target, 0o600); } catch { /* ignore */ }
  }

  // Hand the web UI's login session to the local sync worker (bundled Python on
  // Windows; system python3 elsewhere) so "立即同步" works without a separate
  // CLI login. Tokens stay in the user-private state dir (0600) and logs.
  async function provisionSyncSession() {
    try {
      const cookies = await session.defaultSession.cookies.get({ url: serverUrl });
      const jar = new Map(cookies.map((c) => [c.name, c.value]));
      let access = jar.get('opendocs_session') || '';
      let refresh = jar.get('opendocs_refresh') || '';
      if (!access && !refresh) {
        return { ok: false, code: 401, error: '尚未登录 OpenDocs：请先在窗口中登录再同步' };
      }
      let me = null;
      if (access) {
        try { me = await apiJson('/api/v1/auth/me', { token: access }); } catch (err) {
          if (err && err.status === 401) me = null; else throw err;
        }
      }
      if (!me && refresh) {
        const ref = await apiJson('/api/v1/auth/refresh', { method: 'POST', body: { refresh_token: refresh } });
        access = ref.access_token || '';
        refresh = ref.refresh_token || refresh;
        const csrf = ref.csrf_token || '';
        me = await apiJson('/api/v1/auth/me', { token: access });
        const secure = new URL(serverUrl).protocol === 'https:';
        for (const [name, value] of [['opendocs_session', access], ['opendocs_refresh', refresh], ['opendocs_csrf', csrf]]) {
          if (!value) continue;
          try {
            await session.defaultSession.cookies.set({
              url: serverUrl, name, value, path: '/', secure,
              httpOnly: name !== 'opendocs_csrf', sameSite: 'lax',
            });
          } catch { /* ignore */ }
        }
      }
      if (!me || !me.user || !access) {
        return { ok: false, code: 401, error: '同步登录态无效：请重新登录 OpenDocs' };
      }
      writeSyncConfig({
        server: serverUrl,
        access_token: access,
        refresh_token: refresh,
        csrf_token: me.csrf_token || '',
        device_id: (me.device && me.device.id) || '',
        username: me.user.username || '',
        user: me.user,
        device: me.device || {},
        expires_at: '',
      });
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        code: err && err.status ? err.status : 500,
        error: `同步登录态准备失败: ${err && err.message ? err.message : String(err)}`,
      };
    }
  }

  async function runSyncOnce() {
    if (!syncRoot) return { ok: false, code: -1, stdout: '', stderr: '未选择同步文件夹' };
    const prep = await provisionSyncSession();
    if (!prep.ok) return { ok: false, code: prep.code, stdout: '', stderr: prep.error };
    const script = resolveSyncScriptPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, moduleDir: __dirname });
    const args = [script, ...buildSyncArgs({
      serverUrl,
      root: syncRoot,
      mode: 'sync',
      stateDir: syncStateDir,
    })];
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let child;
      try {
        child = spawn(pythonBin(), args, syncSpawnOptions());
      } catch (err) {
        resolve({ ok: false, code: -1, stdout: '', stderr: err && err.message ? err.message : String(err) });
        return;
      }
      child.stdout.on('data', (d) => { stdout += d.toString(); logLine('[sync]', d); });
      child.stderr.on('data', (d) => { stderr += d.toString(); logLine('[sync:err]', d); });
      child.on('error', (err) => {
        lastSyncResult = { ok: false, code: -1, stdout, stderr: `${stderr}${err.message || err}` };
        resolve(lastSyncResult);
      });
      child.on('close', (code) => {
        lastSyncResult = { ok: code === 0, code: typeof code === 'number' ? code : -1, stdout, stderr };
        resolve(lastSyncResult);
      });
    });
  }

  async function startWatch() {
    if (watchRunning && syncProcess) return { running: true, pid: syncProcess.pid || null };
    if (!syncRoot) throw new Error('未选择同步文件夹');
    const prep = await provisionSyncSession();
    if (!prep.ok) throw new Error(prep.error);
    const script = resolveSyncScriptPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, moduleDir: __dirname });
    const interval = process.env.OPENDOCS_WATCH_INTERVAL || 2;
    const args = [script, ...buildSyncArgs({
      serverUrl,
      root: syncRoot,
      mode: 'watch',
      interval,
      stateDir: syncStateDir,
    })];
    const child = spawn(pythonBin(), args, syncSpawnOptions());
    syncProcess = child;
    watchRunning = true;
    child.stdout.on('data', (d) => logLine('[watch]', d));
    child.stderr.on('data', (d) => logLine('[watch:err]', d));
    child.on('error', (err) => {
      console.error('[desktop] watch spawn failed:', err && err.message ? err.message : err);
    });
    child.on('close', (code) => {
      if (syncProcess === child) {
        syncProcess = null;
        watchRunning = false;
        if (mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.send('opendocs:watch-changed', { running: false, code }); } catch { /* ignore */ }
        }
      }
    });
    return { running: true, pid: child.pid || null };
  }

  function stopWatch() {
    if (!syncProcess) {
      watchRunning = false;
      return { running: false };
    }
    const child = syncProcess;
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    syncProcess = null;
    watchRunning = false;
    return { running: false, pid: child.pid || null };
  }

  function registerIpc() {
    ipcMain.on('opendocs:get-info-sync', (event) => {
      event.returnValue = {
        platform: process.platform,
        appVersion: app.getVersion(),
        serverUrl,
        syncRoot,
        watching: watchRunning,
      };
    });

    handleIpc('opendocs:get-info', async () => ({
      platform: process.platform,
      appVersion: app.getVersion(),
      serverUrl,
      syncRoot,
      watching: watchRunning,
      staticUrl: staticServer ? staticServer.url : '',
    }));

    handleIpc('opendocs:choose-sync-root', async (event) => {
      const parent = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      const result = await dialog.showOpenDialog(parent, {
        title: '选择 OpenDocs 同步文件夹',
        buttonLabel: '选择此文件夹',
        defaultPath: syncRoot || undefined,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) return null;
      setSyncRoot(result.filePaths[0]);
      const sender = event.sender;
      try {
        if (!sender.isDestroyed()) sender.send('opendocs:sync-root-changed', { syncRoot });
      } catch { /* ignore */ }
      return { syncRoot, serverUrl };
    });

    handleIpc('opendocs:sync-now', async () => runSyncOnce());
    handleIpc('opendocs:start-watch', async () => startWatch());
    handleIpc('opendocs:stop-watch', async () => stopWatch());
    handleIpc('opendocs:last-sync', async () => lastSyncResult);
    handleIpc('opendocs:sync-output', async () => syncOutput);

    handleIpc('opendocs:fs:list', async () => vaultFs.list());
    handleIpc('opendocs:fs:read-text', async (_e, p) => vaultFs.readText(p));
    handleIpc('opendocs:fs:read-base64', async (_e, p) => vaultFs.readBase64(p));
    handleIpc('opendocs:fs:write-text', async (_e, p, content) => vaultFs.writeText(p, content));
    handleIpc('opendocs:fs:write-base64', async (_e, p, base64) => vaultFs.writeBase64(p, base64));
    handleIpc('opendocs:fs:mkdir', async (_e, p) => vaultFs.mkdir(p));
    handleIpc('opendocs:fs:rename', async (_e, from, to) => vaultFs.rename(from, to));
    handleIpc('opendocs:fs:remove', async (_e, p) => vaultFs.remove(p));
    handleIpc('opendocs:fs:rmdir', async (_e, p) => vaultFs.rmdir(p));
    handleIpc('opendocs:fs:exists', async (_e, p) => vaultFs.exists(p));
    handleIpc('opendocs:fs:stat', async (_e, p) => vaultFs.stat(p));
  }

  async function chooseSyncFolderFromMenu() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择 OpenDocs 同步文件夹',
      buttonLabel: '选择此文件夹',
      defaultPath: syncRoot || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) return;
    setSyncRoot(result.filePaths[0]);
    mainWindow.webContents.send('opendocs:sync-root-changed', { syncRoot });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitle(`OpenDocs — 同步文件夹: ${syncRoot}`);
    }
  }

  function buildMenu() {
    const isMac = process.platform === 'darwin';
    const template = [];
    if (isMac) {
      template.push({
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      });
    }
    template.push({
      label: '文件',
      submenu: [
        {
          label: '选择同步文件夹…',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => { chooseSyncFolderFromMenu(); },
        },
        { type: 'separator' },
        {
          label: '立即同步',
          accelerator: 'CmdOrCtrl+S',
          click: async () => {
            const result = await runSyncOnce();
            if (!result.ok) console.error(`[desktop] sync failed code=${result.code} ${result.stderr}`);
          },
        },
        {
          label: '开始监听同步文件夹',
          click: async () => {
            try { await startWatch(); } catch (err) { console.error('[desktop] start watch failed:', err && err.message ? err.message : err); }
          },
        },
        {
          label: '停止监听同步文件夹',
          click: () => { stopWatch(); },
        },
        { type: 'separator' },
        {
          label: '重新加载',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
          },
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit', label: '退出' },
      ],
    });
    template.push({
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    });
    template.push({
      label: '视图',
      submenu: [
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
        { role: 'toggleDevTools', label: '开发者工具' },
      ],
    });
    template.push({
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : [{ role: 'close', label: '关闭' }]),
      ],
    });
    return Menu.buildFromTemplate(template);
  }

  function secureWebPreferences() {
    return {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    };
  }

  function attachNavigationGuards(webContents) {
    webContents.on('will-navigate', (event, url) => {
      if (!isAllowedOrigin(url)) event.preventDefault();
    });
  }

  function createWindow() {
    mainWindow = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 760,
      minHeight: 520,
      title: 'OpenDocs',
      backgroundColor: '#ffffff',
      show: false,
      webPreferences: secureWebPreferences(),
    });

    mainWindow.setTitle(`OpenDocs — 同步文件夹: ${syncRoot}`);

    mainWindow.once('ready-to-show', () => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (!url || url === 'about:blank' || isAllowedOrigin(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: { webPreferences: secureWebPreferences() },
        };
      }
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    });

    mainWindow.webContents.on('did-create-window', (child) => {
      attachNavigationGuards(child.webContents);
    });

    attachNavigationGuards(mainWindow.webContents);

    mainWindow.webContents.on('did-fail-load', (_event, code, desc, url) => {
      console.error(`[desktop] did-fail-load code=${code} desc=${desc} url=${url}`);
    });

    mainWindow.webContents.on('render-process-gone', (_event, details) => {
      console.error(`[desktop] render-process-gone reason=${details && details.reason}`);
    });

    mainWindow.webContents.on('did-finish-load', () => {
      console.log(`[desktop] OPENDOCS_DESKTOP_LOADED server=${serverUrl} syncRoot=${syncRoot}`);
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });

    const loadTarget = serverUrl.endsWith('/') ? serverUrl : `${serverUrl}/`;
    mainWindow.loadURL(loadTarget).catch((err) => {
      console.error('[desktop] loadURL failed:', err && err.message ? err.message : err);
    });
  }

  async function bootstrap() {
    const mod = await import(pathToFileURL(path.join(__dirname, 'vault-fs.mjs')).href);
    vaultApi = mod;
    serverUrl = resolveServerUrl(process.argv, process.env);
    appOrigin = new URL(serverUrl).origin;
    syncStateDir = resolveSyncStateDir({ env: process.env, userDataPath: app.getPath('userData') });
    if (!syncStateDir) syncStateDir = path.join(app.getPath('userData'), 'sync');
    setSyncRoot(resolveDefaultSyncRoot());

    const webRoot = resolveWebRootDir({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, moduleDir: __dirname });
    staticServer = await startStaticServer(webRoot);
    console.log(`[desktop] static server ${staticServer.url} -> ${webRoot}`);

    registerIpc();
    Menu.setApplicationMenu(buildMenu());
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }

  app.on('window-all-closed', () => {
    stopWatch();
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    stopWatch();
    if (staticServer && staticServer.server) {
      try { staticServer.server.close(); } catch { /* ignore */ }
    }
  });

  app.whenReady().then(bootstrap).catch((err) => {
    console.error('[desktop] bootstrap failed:', err && err.stack ? err.stack : err);
    app.exit(1);
  });
}
