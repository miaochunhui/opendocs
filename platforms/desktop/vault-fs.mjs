// Vault 文件系统抽象（Electron 桌面壳与本地后端共用）
// OpenDocs 桌面壳安全文件抽象（源自 Obsidian Web MIT 实现，见 LICENSE）：所有路径均为 vault 内相对路径，
// 拒绝绝对路径、./..、空段、隐藏段、控制字符、< > : " \ | ? *、结尾点/空格、超长段，
// 拒绝符号链接（含中间段），写入使用同目录临时文件 + fsync + rename 的原子写。
import { promises as fs, constants as fsConstants, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const FORBIDDEN_CHARS = /[<>:"\\|?*\u0000-\u001f\u007f]/;
const MAX_SEGMENT_BYTES = 255;
const MAX_PATH_LENGTH = 4096;

function vaultError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeNativeError(err, fallbackCode = 'EIO') {
  if (err && typeof err === 'object' && typeof err.code === 'string') {
    if (err.code === 'ELOOP') return vaultError('ELOOP', '拒绝符号链接');
    return err;
  }
  const wrapped = vaultError(fallbackCode, err && err.message ? err.message : String(err));
  wrapped.cause = err;
  return wrapped;
}

export function validateVaultPath(input) {
  if (typeof input !== 'string') throw vaultError('EINVAL', '路径必须是字符串');
  if (input.length === 0) throw vaultError('EINVAL', '路径不能为空');
  if (input.length > MAX_PATH_LENGTH) throw vaultError('ENAMETOOLONG', '路径过长');
  if (input.startsWith('/') || input.startsWith('\\') || path.posix.isAbsolute(input) || path.win32.isAbsolute(input)) {
    throw vaultError('EINVAL', '不允许绝对路径');
  }
  if (input.endsWith('/') || input.endsWith('\\')) throw vaultError('EINVAL', '路径不能以分隔符结尾');
  const segments = input.split('/');
  for (const seg of segments) {
    if (seg === '') throw vaultError('EINVAL', '路径不允许空段');
    if (seg === '.' || seg === '..') throw vaultError('EINVAL', '路径不允许 . 或 .. 段');
    if (seg.startsWith('.')) throw vaultError('EINVAL', '路径不允许隐藏段');
    if (FORBIDDEN_CHARS.test(seg)) throw vaultError('EINVAL', '路径包含非法字符');
    if (seg.endsWith('.') || seg.endsWith(' ')) throw vaultError('EINVAL', '路径段不允许以点或空格结尾');
    if (Buffer.byteLength(seg, 'utf8') > MAX_SEGMENT_BYTES) {
      throw vaultError('ENAMETOOLONG', '路径段过长');
    }
    // 防御性检查：任何反斜杠都已由上一步拒绝，这里再排除 Windows 保留设备名以免跨平台歧义
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(seg)) {
      throw vaultError('EINVAL', '路径段为系统保留名');
    }
  }
  return segments;
}

function decodeBase64Strict(base64) {
  if (typeof base64 !== 'string') throw vaultError('EINVAL', 'base64 内容必须是字符串');
  const compact = base64.replace(/[\r\n\t ]+/g, '');
  if (compact.length === 0) return Buffer.alloc(0);
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw vaultError('EINVAL', '无效的 base64 内容');
  }
  const padIndex = compact.indexOf('=');
  if (padIndex !== -1 && padIndex < compact.length - 2) {
    throw vaultError('EINVAL', '无效的 base64 填充');
  }
  return Buffer.from(compact, 'base64');
}

export function createVaultFs(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.length === 0) {
    throw vaultError('EINVAL', 'rootDir 必须是非空字符串');
  }
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  const root = realpathSync(rootDir);

  function resolveChecked(segments) {
    const full = path.join(root, ...segments);
    const rel = path.relative(root, full);
    if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw vaultError('EINVAL', '路径越出 vault 根目录');
    }
    return full;
  }

  async function lstatOrNull(full) {
    try {
      return await fs.lstat(full);
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw normalizeNativeError(err);
    }
  }

  // 校验所有中间段：不存在则（视 allowMissing）停止，符号链接一律拒绝，非目录报 ENOTDIR。
  async function checkAncestors(segments, { allowMissing = true } = {}) {
    for (let i = 0; i < segments.length - 1; i += 1) {
      const partial = resolveChecked(segments.slice(0, i + 1));
      const st = await lstatOrNull(partial);
      if (!st) {
        if (allowMissing) return { missingAt: i };
        throw vaultError('ENOENT', '路径不存在');
      }
      if (st.isSymbolicLink()) throw vaultError('ELOOP', '拒绝符号链接路径');
      if (!st.isDirectory()) throw vaultError('ENOTDIR', '中间路径不是目录');
    }
    return { missingAt: -1 };
  }

  async function checkNoSymlinkTarget(full) {
    const st = await lstatOrNull(full);
    if (st && st.isSymbolicLink()) throw vaultError('ELOOP', '拒绝符号链接路径');
    return st;
  }

  // 安全递归建目录：逐段 lstat，拒绝任何符号链接。
  async function ensureDirSafe(segments) {
    let current = root;
    for (const seg of segments) {
      current = path.join(current, seg);
      const st = await lstatOrNull(current);
      if (st) {
        if (st.isSymbolicLink()) throw vaultError('ELOOP', '拒绝符号链接路径');
        if (!st.isDirectory()) throw vaultError('ENOTDIR', '路径不是目录');
        continue;
      }
      try {
        await fs.mkdir(current, { mode: 0o700 });
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          const again = await lstatOrNull(current);
          if (again && again.isSymbolicLink()) throw vaultError('ELOOP', '拒绝符号链接路径');
          if (again && again.isDirectory()) continue;
          throw vaultError('ENOTDIR', '路径不是目录');
        }
        throw normalizeNativeError(err);
      }
    }
  }

  async function resolveExisting(segments) {
    await checkAncestors(segments, { allowMissing: false });
    const full = resolveChecked(segments);
    const st = await checkNoSymlinkTarget(full);
    if (!st) throw vaultError('ENOENT', '路径不存在');
    return { full, st };
  }

  async function readBuffer(segments) {
    const { full, st } = await resolveExisting(segments);
    if (!st.isFile()) throw vaultError('EISDIR', '目标不是普通文件');
    try {
      const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
      const handle = await fs.open(full, flags);
      try {
        const st2 = await handle.stat();
        if (!st2.isFile()) throw vaultError('EISDIR', '目标不是普通文件');
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (err) {
      throw normalizeNativeError(err);
    }
  }

  async function atomicWrite(segments, data) {
    const parentSegments = segments.slice(0, -1);
    await ensureDirSafe(parentSegments);
    const full = resolveChecked(segments);
    const existing = await checkNoSymlinkTarget(full);
    if (existing && existing.isDirectory()) throw vaultError('EISDIR', '目标是目录');
    const dir = path.dirname(full);
    const tmp = path.join(dir, `.opendocs-tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
    let handle = null;
    try {
      handle = await fs.open(tmp, 'wx', 0o600);
      await handle.writeFile(data);
      await handle.sync();
      await handle.close();
      handle = null;
      // rename 前再次确认目标未被替换成符号链接
      const beforeRename = await checkNoSymlinkTarget(full);
      if (beforeRename && beforeRename.isDirectory()) throw vaultError('EISDIR', '目标是目录');
      await fs.rename(tmp, full);
    } catch (err) {
      if (handle) {
        try { await handle.close(); } catch { /* ignore */ }
      }
      try { await fs.unlink(tmp); } catch { /* ignore */ }
      throw normalizeNativeError(err);
    }
  }

  async function list() {
    const files = [];
    const folders = [];
    async function walk(dirFull, relPrefix) {
      let entries;
      try {
        entries = await fs.readdir(dirFull, { withFileTypes: true });
      } catch (err) {
        throw normalizeNativeError(err);
      }
      for (const entry of entries) {
        const name = entry.name;
        if (name.startsWith('.')) continue;
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        const full = path.join(dirFull, name);
        if (entry.isSymbolicLink()) continue;
        let st;
        try {
          st = await fs.lstat(full);
        } catch (err) {
          if (err && err.code === 'ENOENT') continue;
          throw normalizeNativeError(err);
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          folders.push(rel);
          await walk(full, rel);
        } else if (st.isFile()) {
          files.push({ path: rel, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
        }
      }
    }
    await walk(root, '');
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    folders.sort();
    return { files, folders };
  }

  return {
    async list() {
      return list();
    },

    async readText(relPath) {
      const segments = validateVaultPath(relPath);
      const buf = await readBuffer(segments);
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buf);
      } catch {
        throw vaultError('EINVAL', '文件不是有效的 UTF-8 文本');
      }
    },

    async readBase64(relPath) {
      const segments = validateVaultPath(relPath);
      const buf = await readBuffer(segments);
      return buf.toString('base64');
    },

    async writeText(relPath, content) {
      const segments = validateVaultPath(relPath);
      if (typeof content !== 'string') throw vaultError('EINVAL', 'content 必须是字符串');
      await atomicWrite(segments, Buffer.from(content, 'utf8'));
    },

    async writeBase64(relPath, base64) {
      const segments = validateVaultPath(relPath);
      const buf = decodeBase64Strict(base64);
      await atomicWrite(segments, buf);
    },

    async mkdir(relPath) {
      const segments = validateVaultPath(relPath);
      await ensureDirSafe(segments);
    },

    async rename(fromPath, toPath) {
      const fromSegments = validateVaultPath(fromPath);
      const toSegments = validateVaultPath(toPath);
      if (fromSegments.join('/') === toSegments.join('/')) {
        await resolveExisting(fromSegments);
        return;
      }
      const source = await resolveExisting(fromSegments);
      const fromRel = fromSegments.join('/');
      const toRel = toSegments.join('/');
      if (source.st.isDirectory() && toRel.startsWith(fromRel + '/')) {
        throw vaultError('EINVAL', '不能把目录移动到它自己的子目录');
      }
      await ensureDirSafe(toSegments.slice(0, -1));
      const destFull = resolveChecked(toSegments);
      const destSt = await checkNoSymlinkTarget(destFull);
      if (destSt) throw vaultError('EEXIST', '目标路径已存在');
      try {
        await fs.rename(source.full, destFull);
      } catch (err) {
        throw normalizeNativeError(err);
      }
    },

    async remove(relPath) {
      const segments = validateVaultPath(relPath);
      const { full, st } = await resolveExisting(segments);
      if (st.isDirectory()) throw vaultError('EISDIR', 'remove 只能删除文件');
      if (!st.isFile()) throw vaultError('EINVAL', '目标不是普通文件');
      try {
        await fs.unlink(full);
      } catch (err) {
        throw normalizeNativeError(err);
      }
    },

    async rmdir(relPath) {
      const segments = validateVaultPath(relPath);
      const { full, st } = await resolveExisting(segments);
      if (!st.isDirectory()) throw vaultError('ENOTDIR', 'rmdir 只能删除目录');
      let entries;
      try {
        entries = await fs.readdir(full);
      } catch (err) {
        throw normalizeNativeError(err);
      }
      if (entries.length > 0) throw vaultError('ENOTEMPTY', '目录非空');
      try {
        await fs.rmdir(full);
      } catch (err) {
        throw normalizeNativeError(err);
      }
    },

    async exists(relPath) {
      const segments = validateVaultPath(relPath);
      for (let i = 0; i < segments.length - 1; i += 1) {
        const partial = resolveChecked(segments.slice(0, i + 1));
        const st = await lstatOrNull(partial);
        if (!st) return false;
        if (st.isSymbolicLink()) throw vaultError('ELOOP', '拒绝符号链接路径');
        if (!st.isDirectory()) return false;
      }
      const full = resolveChecked(segments);
      const st = await checkNoSymlinkTarget(full);
      return Boolean(st);
    },

    async stat(relPath) {
      const segments = validateVaultPath(relPath);
      for (let i = 0; i < segments.length - 1; i += 1) {
        const partial = resolveChecked(segments.slice(0, i + 1));
        const st = await lstatOrNull(partial);
        if (!st) return null;
        if (st.isSymbolicLink()) throw vaultError('ELOOP', '拒绝符号链接路径');
        if (!st.isDirectory()) return null;
      }
      const full = resolveChecked(segments);
      let st = await checkNoSymlinkTarget(full);
      if (!st) return null;
      if (st.isSymbolicLink()) throw vaultError('ELOOP', '拒绝符号链接路径');
      return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
    },
  };
}

export default createVaultFs;
