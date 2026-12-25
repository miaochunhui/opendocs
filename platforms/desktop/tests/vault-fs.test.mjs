import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createVaultFs, validateVaultPath } from '../vault-fs.mjs';

async function makeVault() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'opendocs-vault-test-'));
  const vault = createVaultFs(root);
  return {
    root,
    vault,
    cleanup: async () => {
      await fsp.rm(root, { recursive: true, force: true });
    },
  };
}

async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

test('validateVaultPath 拒绝非法路径，接受合法相对路径', () => {
  const bad = [
    '',
    '/abs/path.md',
    '\\server\\share',
    'C:\\Windows\\x',
    'a//b.md',
    'a/',
    '/a',
    '.',
    '..',
    './a.md',
    '../a.md',
    'a/./b.md',
    'a/../b.md',
    '.hidden.md',
    'dir/.hidden/x.md',
    'a<b.md', 'a>b.md', 'a:b.md', 'a"b.md', 'a\\b.md', 'a|b.md', 'a?b.md', 'a*b.md',
    'a\u0000b.md', 'a\u001fb.md', 'a\u007fb.md', 'a\nb.md',
    'bad.', 'bad ', 'dir./file.md', 'dir /file.md',
    'a/' + 'x'.repeat(256) + '.md',
    'note.md/',
  ];
  for (const p of bad) {
    assert.throws(() => validateVaultPath(p), (err) => Boolean(err && typeof err.code === 'string' && err.code.length > 0), `应拒绝: ${JSON.stringify(p)}`);
  }
  for (const badType of [null, undefined, 42, {}, []]) {
    assert.throws(() => validateVaultPath(badType), (err) => err && err.code === 'EINVAL');
  }
  assert.deepEqual(validateVaultPath('a.md'), ['a.md']);
  assert.deepEqual(validateVaultPath('dir/sub/笔记.md'), ['dir', 'sub', '笔记.md']);
  assert.deepEqual(validateVaultPath('attachments/a.png'), ['attachments', 'a.png']);
  assert.deepEqual(validateVaultPath('my note (1).md'), ['my note (1).md']);
  assert.deepEqual(validateVaultPath('a..b.md'), ['a..b.md']);
  assert.deepEqual(validateVaultPath('seg-' + 'x'.repeat(248) + '.md'), ['seg-' + 'x'.repeat(248) + '.md']);
});

test('所有 fs 方法对非法路径抛出 EINVAL', async () => {
  const { vault, cleanup } = await makeVault();
  try {
    const invalid = ['../escape.md', '/etc/passwd', '.hidden', 'a//b', 'a:b', 'dot.', 'sp '];
    for (const p of invalid) {
      await rejectsWithCode(vault.writeText(p, 'x'), 'EINVAL');
      await rejectsWithCode(vault.writeBase64(p, 'eA=='), 'EINVAL');
      await rejectsWithCode(vault.readText(p), 'EINVAL');
      await rejectsWithCode(vault.readBase64(p), 'EINVAL');
      await rejectsWithCode(vault.mkdir(p), 'EINVAL');
      await rejectsWithCode(vault.rename(p, 'ok.md'), 'EINVAL');
      await rejectsWithCode(vault.rename('ok.md', p), 'EINVAL');
      await rejectsWithCode(vault.remove(p), 'EINVAL');
      await rejectsWithCode(vault.rmdir(p), 'EINVAL');
      await rejectsWithCode(vault.exists(p), 'EINVAL');
      await rejectsWithCode(vault.stat(p), 'EINVAL');
    }
  } finally {
    await cleanup();
  }
});

test('writeText/readText/stat/exists/list 基本读写与递归目录', async () => {
  const { root, vault, cleanup } = await makeVault();
  try {
    assert.equal(await vault.exists('a.md'), false);
    assert.equal(await vault.stat('a.md'), null);
    await vault.writeText('a.md', '# 你好\n');
    await vault.writeText('dir/sub/b.md', 'B');
    await vault.writeText('attachments/pic.txt', 'binary-ish');

    assert.equal(await vault.readText('a.md'), '# 你好\n');
    assert.equal(await vault.readText('dir/sub/b.md'), 'B');
    assert.equal(await vault.exists('a.md'), true);
    assert.equal(await vault.exists('dir'), true);
    assert.equal(await vault.exists('missing/x.md'), false);
    assert.equal(await vault.stat('missing/x.md'), null);

    const st = await vault.stat('a.md');
    assert.equal(st.size, Buffer.byteLength('# 你好\n'));
    assert.equal(typeof st.mtimeMs, 'number');
    assert.equal(typeof st.ctimeMs, 'number');

    const listing = await vault.list();
    assert.deepEqual(listing.files.map((f) => f.path), ['a.md', 'attachments/pic.txt', 'dir/sub/b.md']);
    assert.deepEqual(listing.folders, ['attachments', 'dir', 'dir/sub']);
    for (const f of listing.files) {
      assert.equal(typeof f.size, 'number');
      assert.equal(typeof f.mtimeMs, 'number');
      assert.equal(typeof f.ctimeMs, 'number');
    }

    // 隐藏文件/目录不出现在 list 中
    await fsp.writeFile(path.join(root, '.secret.md'), 'hidden');
    await fsp.mkdir(path.join(root, '.git'));
    await fsp.writeFile(path.join(root, '.git', 'config'), 'hidden');
    await fsp.mkdir(path.join(root, 'dir', '.cache'));
    await fsp.writeFile(path.join(root, 'dir', '.cache', 'x'), 'hidden');
    const listing2 = await vault.list();
    assert.deepEqual(listing2.files.map((f) => f.path), ['a.md', 'attachments/pic.txt', 'dir/sub/b.md']);
    assert.deepEqual(listing2.folders, ['attachments', 'dir', 'dir/sub']);
  } finally {
    await cleanup();
  }
});

test('写文件为原子写：覆盖旧内容、不遗留临时文件', async () => {
  const { root, vault, cleanup } = await makeVault();
  try {
    await vault.writeText('note.md', 'old-content');
    await vault.writeText('note.md', 'new-content-longer');
    assert.equal(await vault.readText('note.md'), 'new-content-longer');
    // 并发原子写不应产生损坏或残留隐藏临时文件
    await Promise.all(Array.from({ length: 12 }, (_, i) => vault.writeText('note.md', `v${i}`)));
    const content = await vault.readText('note.md');
    assert.match(content, /^v\d+$/);
    const entries = await fsp.readdir(root);
    assert.deepEqual(entries.filter((n) => n.startsWith('.opendocs-tmp-')), []);
    assert.deepEqual((await vault.list()).files.map((f) => f.path), ['note.md']);
  } finally {
    await cleanup();
  }
});

test('readBase64/writeBase64 往返与非法 base64 拒绝', async () => {
  const { vault, cleanup } = await makeVault();
  try {
    const bytes = Buffer.from([0, 1, 2, 250, 255, 10]);
    await vault.writeBase64('attachments/bin.dat', bytes.toString('base64'));
    assert.deepEqual(Buffer.from(await vault.readBase64('attachments/bin.dat'), 'base64'), bytes);
    await vault.writeBase64('empty.bin', '');
    assert.equal(await vault.readBase64('empty.bin'), '');
    await vault.writeBase64('ws.bin', 'YQ==\n');
    assert.equal(await vault.readText('ws.bin'), 'a');

    for (const bad of ['not base64!!', 'abc', 'a===', 'YWJj=', '====', 123, null]) {
      await rejectsWithCode(vault.writeBase64('bad.bin', bad), 'EINVAL');
    }
    assert.equal(await vault.exists('bad.bin'), false);
  } finally {
    await cleanup();
  }
});

test('readText 拒绝非 UTF-8 内容', async () => {
  const { root, vault, cleanup } = await makeVault();
  try {
    await fsp.writeFile(path.join(root, 'latin1.txt'), Buffer.from([0xff, 0xfe, 0xfd]));
    await rejectsWithCode(vault.readText('latin1.txt'), 'EINVAL');
  } finally {
    await cleanup();
  }
});

test('mkdir / rename / remove / rmdir 语义', async () => {
  const { vault, cleanup } = await makeVault();
  try {
    await vault.mkdir('empty-dir');
    await vault.mkdir('empty-dir'); // 幂等
    await vault.mkdir('a/b/c');
    assert.equal(await vault.exists('a/b/c'), true);
    await rejectsWithCode(vault.rmdir('a'), 'ENOTEMPTY');

    await vault.writeText('a/b/c/n.md', 'N');
    await vault.writeText('other.md', 'O');
    await vault.mkdir('target');

    // 文件重命名
    await vault.rename('other.md', 'target/moved.md');
    assert.equal(await vault.exists('other.md'), false);
    assert.equal(await vault.readText('target/moved.md'), 'O');
    // 目录重命名（含嵌套文件）
    await vault.rename('a', 'renamed');
    assert.equal(await vault.readText('renamed/b/c/n.md'), 'N');
    assert.equal(await vault.exists('a'), false);

    // 目标已存在 / 目录移入自身 / 源不存在
    await vault.writeText('dup.md', 'x');
    await rejectsWithCode(vault.rename('dup.md', 'target/moved.md'), 'EEXIST');
    await rejectsWithCode(vault.rename('renamed', 'renamed/sub'), 'EINVAL');
    await rejectsWithCode(vault.rename('missing.md', 'x.md'), 'ENOENT');
    await rejectsWithCode(vault.rename('gone.md', 'gone.md'), 'ENOENT'); // 源不存在时仍报 ENOENT
    await vault.rename('dup.md', 'dup.md'); // 存在时 no-op

    // remove 只删文件，rmdir 只删空目录
    await rejectsWithCode(vault.remove('renamed'), 'EISDIR');
    await rejectsWithCode(vault.remove('missing.md'), 'ENOENT');
    await rejectsWithCode(vault.rmdir('renamed/b/c/n.md'), 'ENOTDIR');
    await rejectsWithCode(vault.mkdir('dup.md'), 'ENOTDIR');
    await vault.writeText('renamed/b/c/n.md', 'N2');
    await vault.remove('renamed/b/c/n.md');
    assert.equal(await vault.exists('renamed/b/c/n.md'), false);
    await vault.rmdir('renamed/b/c');
    assert.equal(await vault.exists('renamed/b/c'), false);
    await vault.rmdir('empty-dir');
    assert.equal(await vault.exists('empty-dir'), false);

    // 写入目标为目录
    await rejectsWithCode(vault.writeText('target', 'x'), 'EISDIR');
  } finally {
    await cleanup();
  }
});

test('拒绝符号链接：目标、中间段、rename 源/目标，且不泄露到 vault 外', async () => {
  const { root, vault, cleanup } = await makeVault();
  const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'opendocs-outside-'));
  try {
    const outsideFile = path.join(outside, 'secret.txt');
    await fsp.writeFile(outsideFile, 'OUTSIDE_SECRET');
    await fsp.mkdir(path.join(outside, 'sub'));

    await fsp.symlink(outsideFile, path.join(root, 'link-file.txt'));
    await fsp.symlink(outside, path.join(root, 'link-dir'));
    try {
      await fsp.symlink(path.join(outsideFile), path.join(root, 'broken-link'), 'file').catch(() => {});
    } catch { /* ignore */ }

    await rejectsWithCode(vault.readText('link-file.txt'), 'ELOOP');
    await rejectsWithCode(vault.readBase64('link-file.txt'), 'ELOOP');
    await rejectsWithCode(vault.writeText('link-file.txt', 'x'), 'ELOOP');
    await rejectsWithCode(vault.exists('link-file.txt'), 'ELOOP');
    await rejectsWithCode(vault.stat('link-file.txt'), 'ELOOP');
    await rejectsWithCode(vault.remove('link-file.txt'), 'ELOOP');
    await rejectsWithCode(vault.rename('link-file.txt', 'out.md'), 'ELOOP');
    await rejectsWithCode(vault.mkdir('link-dir'), 'ELOOP');

    await rejectsWithCode(vault.readText('link-dir/secret.txt'), 'ELOOP');
    await rejectsWithCode(vault.writeText('link-dir/new.txt', 'ESCAPE'), 'ELOOP');
    await rejectsWithCode(vault.mkdir('link-dir/newdir'), 'ELOOP');
    await rejectsWithCode(vault.exists('link-dir/secret.txt'), 'ELOOP');
    await rejectsWithCode(vault.stat('link-dir/secret.txt'), 'ELOOP');
    await rejectsWithCode(vault.rename('link-dir/secret.txt', 'out.txt'), 'ELOOP');

    // rename 目标为符号链接 / 中间段为符号链接
    await vault.writeText('normal.md', 'ok');
    await rejectsWithCode(vault.rename('normal.md', 'link-file.txt'), 'ELOOP');
    await rejectsWithCode(vault.rename('normal.md', 'link-dir/x.md'), 'ELOOP');

    // list 忽略符号链接（不跟随、不列出）
    await vault.writeText('real.md', 'real');
    const listing = await vault.list();
    assert.deepEqual(listing.files.map((f) => f.path), ['normal.md', 'real.md']);
    assert.deepEqual(listing.folders, []);

    // 确认没有文件逃逸到 vault 外
    assert.equal(await fsp.readFile(outsideFile, 'utf8'), 'OUTSIDE_SECRET');
    assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
    assert.equal(fs.existsSync(path.join(outside, 'newdir')), false);
    assert.equal(fs.existsSync(path.join(outside, 'x.md')), false);
  } finally {
    await cleanup();
    await fsp.rm(outside, { recursive: true, force: true });
  }
});

test('createVaultFs 自动创建不存在的 root，多实例隔离', async () => {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'opendocs-base-'));
  try {
    const rootA = path.join(base, 'nested', 'vault-a');
    const rootB = path.join(base, 'vault-b');
    const a = createVaultFs(rootA);
    const b = createVaultFs(rootB);
    await a.writeText('only-a.md', 'A');
    await b.writeText('only-b.md', 'B');
    assert.deepEqual((await a.list()).files.map((f) => f.path), ['only-a.md']);
    assert.deepEqual((await b.list()).files.map((f) => f.path), ['only-b.md']);
    assert.equal(await a.exists('only-b.md'), false);
  } finally {
    await fsp.rm(base, { recursive: true, force: true });
  }
});
