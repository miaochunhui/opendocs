import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startStaticServer, resolveStaticPath, createStaticServer } = require('../main.cjs');
const REPO_WEB = path.resolve(import.meta.dirname, '..', '..', '..', 'opendocs', 'web');

function rawGetStatus(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

async function makeWebRoot() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'opendocs-web-test-'));
  await fsp.mkdir(path.join(root, 'js'));
  await fsp.mkdir(path.join(root, 'css'));
  await fsp.mkdir(path.join(root, 'assets'));
  await fsp.mkdir(path.join(root, 'sub', 'deep'), { recursive: true });
  await fsp.writeFile(path.join(root, 'index.html'), '<!doctype html><html><body><div id="root">home</div></body></html>');
  await fsp.writeFile(path.join(root, 'js', 'main.js'), 'export const ok = true;\n');
  await fsp.writeFile(path.join(root, 'css', 'app.css'), 'body{color:#fff}\n');
  await fsp.writeFile(path.join(root, 'assets', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  await fsp.writeFile(path.join(root, 'sub', 'deep', 'note.md'), '# note\n');
  await fsp.writeFile(path.join(root, '.hidden'), 'secret');
  return root;
}

test('resolveStaticPath 映射与越界防护', () => {
  assert.equal(resolveStaticPath('/web', '/'), '/web/index.html');
  assert.equal(resolveStaticPath('/web', '/js/main.js'), '/web/js/main.js');
  assert.equal(resolveStaticPath('/web', '/js/main.js?v=1#x'), '/web/js/main.js');
  assert.equal(resolveStaticPath('/web', '/a/../secret'), null);
  assert.equal(resolveStaticPath('/web', '/../etc/passwd'), null);
  assert.equal(resolveStaticPath('/web', '/%2e%2e/%2e%2e/etc/passwd'), null);
  assert.equal(resolveStaticPath('/web', '/..%2fsecret'), null);
  assert.equal(resolveStaticPath('/web', '/%00'), null);
  assert.equal(resolveStaticPath('/web', '/%zz'), null);
  assert.equal(resolveStaticPath('/web', '//evil'), null);
});

test('静态服务器：首页、MIME、HEAD、404、越界、目录、隐藏文件与符号链接', async () => {
  const root = await makeWebRoot();
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'opendocs-web-outside-'));
  await fsp.writeFile(path.join(outside, 'leak.txt'), 'LEAK');
  await fsp.symlink(path.join(outside, 'leak.txt'), path.join(root, 'leak.txt'));
  await fsp.symlink(outside, path.join(root, 'outside-link'));
  const srv = await startStaticServer(root);
  try {
    assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const base = srv.url.replace(/\/$/, '');

    let res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(await res.text(), /id="root"/);

    res = await fetch(`${base}/index.html?x=1`);
    assert.equal(res.status, 200);

    res = await fetch(`${base}/js/main.js`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.match(await res.text(), /export const ok/);

    res = await fetch(`${base}/css/app.css`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/css; charset=utf-8');

    res = await fetch(`${base}/assets/logo.svg`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/svg+xml');

    res = await fetch(`${base}/sub/deep/note.md`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/markdown/);

    res = await fetch(`${base}/js/main.js`, { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '');

    for (const unknown of ['/missing.html', '/js', '/sub', '/.hidden', '/api/v1/health', '/api/v1/files']) {
      res = await fetch(`${base}${unknown}`);
      assert.equal(res.status, 404, `应 404: ${unknown}`);
    }

    for (const traversal of ['/../secret', '/%2e%2e/%2e%2e/etc/passwd', '/js/../../index.html', '/..%2f..%2fetc%2fpasswd', '//evil/x']) {
      const status = await rawGetStatus(srv.port, traversal);
      assert.equal(status, 404, `应 404: ${traversal}`);
    }

    res = await fetch(`${base}/leak.txt`);
    assert.equal(res.status, 404);
    res = await fetch(`${base}/outside-link/leak.txt`);
    assert.equal(res.status, 404);

    res = await fetch(`${base}/`, { method: 'POST', body: 'x' });
    assert.equal(res.status, 405);
  } finally {
    await srv.close();
    await fsp.rm(root, { recursive: true, force: true });
    await fsp.rm(outside, { recursive: true, force: true });
  }
});

test('静态服务器：并发请求与 createStaticServer 可直接 listen', async () => {
  const root = await makeWebRoot();
  const server = createStaticServer(root);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const paths = ['/', '/js/main.js', '/css/app.css', '/assets/logo.svg', '/sub/deep/note.md', '/'];
    const results = await Promise.all(paths.map(async (p) => {
      const res = await fetch(base + p);
      return { p, status: res.status, body: await res.text() };
    }));
    for (const r of results) {
      assert.equal(r.status, 200, r.p);
      assert.ok(r.body.length > 0, r.p);
    }
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('静态服务器：服务 opendocs/web 并拒绝未知 /api 路径', async () => {
  const srv = await startStaticServer(REPO_WEB);
  try {
    let res = await fetch(srv.url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    const html = await res.text();
    assert.match(html, /<title>OpenDocs<\/title>/);
    assert.match(html, /app\.js/);

    res = await fetch(`${srv.url}app.js`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');

    res = await fetch(`${srv.url}style.css`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/css; charset=utf-8');

    res = await fetch(`${srv.url}api/v1/health`);
    assert.equal(res.status, 404);

    res = await fetch(srv.url, { method: 'PUT' });
    assert.equal(res.status, 405);
  } finally {
    await srv.close();
  }
});
