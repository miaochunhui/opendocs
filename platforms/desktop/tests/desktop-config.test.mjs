import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  DEFAULT_SERVER_URL,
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
} = require('../main.cjs');

test('默认服务器与 OPENDOCS_SERVER / --server 解析', () => {
  assert.equal(DEFAULT_SERVER_URL, 'https://opendocs.ai4everyone.top');
  assert.equal(resolveServerUrl([], {}), 'https://opendocs.ai4everyone.top');
  assert.equal(resolveServerUrl([], { OPENDOCS_SERVER: 'https://docs.example.com/' }), 'https://docs.example.com');
  assert.equal(resolveServerUrl(['--server', 'http://<server-host>:18110'], { OPENDOCS_SERVER: 'https://ignored.example' }), 'http://<server-host>:18110');
  assert.equal(resolveServerUrl(['--server=http://127.0.0.1:18101/'], {}), 'http://127.0.0.1:18101');
  assert.equal(parseCliValue([], '--server'), null);
  assert.equal(parseCliValue(['--server='], '--server'), null);
});

test('非法 server URL 被拒绝', () => {
  for (const bad of ['', '   ', 'ftp://host', 'file:///etc/passwd', 'javascript:alert(1)', 'http://user:pass@host:18100', 'not a url']) {
    assert.throws(() => normalizeServerUrl(bad), /OpenDocs|URL/);
  }
  assert.throws(() => resolveServerUrl([], { OPENDOCS_SERVER: 'ftp://x' }));
});

test('同步文件夹覆盖解析', () => {
  assert.equal(resolveSyncRootOverride([], {}), null);
  assert.equal(resolveSyncRootOverride(['--sync-root', '/tmp/od-sync'], {}), '/tmp/od-sync');
  assert.equal(resolveSyncRootOverride([], { OPENDOCS_SYNC_ROOT: '/tmp/od-env' }), '/tmp/od-env');
  assert.equal(resolveSyncRootOverride(['--sync-root=/tmp/od-eq'], {}), '/tmp/od-eq');
});

test('buildSyncArgs 生成 sync / watch 命令参数', () => {
  assert.deepEqual(
    buildSyncArgs({ serverUrl: 'http://127.0.0.1:18100', root: '/tmp/sync' }),
    ['--server', 'http://127.0.0.1:18100', 'sync', '--root', '/tmp/sync'],
  );
  assert.deepEqual(
    buildSyncArgs({ serverUrl: 'http://127.0.0.1:18100/', root: '/tmp/sync', mode: 'watch', interval: 1.5, stateDir: '/tmp/state' }),
    ['--server', 'http://127.0.0.1:18100', '--state-dir', '/tmp/state', 'watch', '--root', '/tmp/sync', '--interval', '1.5'],
  );
  assert.deepEqual(
    buildSyncArgs({ serverUrl: 'http://127.0.0.1:18100', root: '/tmp/sync', mode: 'watch', interval: 'bad' }),
    ['--server', 'http://127.0.0.1:18100', 'watch', '--root', '/tmp/sync', '--interval', '2'],
  );
  assert.throws(() => buildSyncArgs({ serverUrl: 'http://127.0.0.1:18100', root: '' }));
  assert.throws(() => buildSyncArgs({ serverUrl: 'http://127.0.0.1:18100', root: '/tmp/sync', mode: 'other' }));
});

test('脚本、仓库根与 web 目录解析存在且不越界', () => {
  const script = resolveSyncScriptPath();
  assert.equal(script, path.resolve(import.meta.dirname, '..', '..', '..', 'client', 'opendocs_sync.py'));
  assert.equal(fs.existsSync(script), true);
  assert.match(fs.readFileSync(script, 'utf8'), /DEFAULT_SERVER = "http:\/\/127\.0\.0\.1:18100"/);

  const cwd = resolveSyncCwd();
  assert.equal(cwd, path.resolve(import.meta.dirname, '..', '..', '..'));
  assert.equal(fs.existsSync(path.join(cwd, 'client', 'opendocs_sync.py')), true);

  const webRoot = resolveWebRootDir();
  assert.equal(fs.existsSync(path.join(webRoot, 'index.html')), true);
  assert.match(fs.readFileSync(path.join(webRoot, 'index.html'), 'utf8'), /<title>OpenDocs<\/title>/);

  assert.equal(
    resolveSyncScriptPath({ packaged: true, resourcesPath: '/opt/OpenDocs/resources' }),
    '/opt/OpenDocs/resources/client/opendocs_sync.py',
  );
  assert.equal(
    resolveWebRootDir({ packaged: true, resourcesPath: '/opt/OpenDocs/resources' }),
    '/opt/OpenDocs/resources/web',
  );
});

test('Windows 打包 Python 与同步状态目录解析', () => {
  assert.equal(resolvePythonBin({ platform: 'linux', env: {} }), 'python3');
  assert.equal(resolvePythonBin({ platform: 'linux', env: { OPENDOCS_PYTHON: '/usr/bin/python3.12' } }), '/usr/bin/python3.12');
  assert.equal(
    resolvePythonBin({ platform: 'win32', packaged: true, resourcesPath: '/opt/OpenDocs/resources', env: {} }),
    path.join('/opt/OpenDocs/resources', 'python', 'python.exe'),
  );
  assert.equal(resolvePythonBin({ platform: 'win32', packaged: true, resourcesPath: '/opt/OpenDocs/resources', env: { OPENDOCS_PYTHON: 'C:/py/python.exe' } }), 'C:/py/python.exe');
  assert.equal(resolveSyncStateDir({ env: {}, userDataPath: '/home/u/.config/OpenDocs' }), path.join('/home/u/.config/OpenDocs', 'sync'));
  assert.equal(resolveSyncStateDir({ env: { OPENDOCS_STATE_DIR: '/tmp/od-state' }, userDataPath: '/x' }), path.resolve('/tmp/od-state'));
});
