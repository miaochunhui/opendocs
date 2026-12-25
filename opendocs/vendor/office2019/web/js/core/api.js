/* 文档 API：优先服务端；服务端不可用时退化为浏览器 localStorage（离线/静态预览） */
const LS_KEY = 'office2019.local-docs.v1';
const LS_RECENT = 'office2019.recent.v1';
export const API_BASE = '/office-api';
export const api = { online: false, config: null, health: null, error: null };

let cachedCsrf = '';

function readCookie(name) {
  try {
    for (const part of String(document.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
  } catch (_) {}
  return '';
}

/* Cookie-authenticated writes need X-CSRF-Token. Prefer the readable
   opendocs_csrf cookie; fall back to /api/v1/auth/me for pre-upgrade sessions. */
async function ensureCsrf() {
  const fromCookie = readCookie('opendocs_csrf');
  if (fromCookie) { cachedCsrf = fromCookie; return fromCookie; }
  if (cachedCsrf) return cachedCsrf;
  try {
    const res = await fetch('/api/v1/auth/me', { credentials: 'same-origin', headers: { 'Accept': 'application/json' } });
    if (res.ok) {
      const data = await res.json();
      if (data && data.csrf_token) { cachedCsrf = String(data.csrf_token); return cachedCsrf; }
    }
  } catch (_) {}
  return '';
}

async function fetchJson(path, opts = {}, timeout = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = { 'Accept': 'application/json', ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) };
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const csrf = await ensureCsrf();
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }
    const res = await fetch(path, { ...opts, credentials: 'same-origin', cache: 'no-store', signal: ctrl.signal, headers });
    let data = null;
    const text = await res.text();
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok) {
      const err = new Error((data && (data.message || data.error)) || ('HTTP ' + res.status));
      err.status = res.status; err.data = data; throw err;
    }
    return data;
  } finally { clearTimeout(timer); }
}

export async function initApi() {
  try {
    const [health, config] = await Promise.all([fetchJson(API_BASE + '/health', {}, 4000), fetchJson(API_BASE + '/config', {}, 4000)]);
    api.health = health; api.config = config; api.online = true; api.error = null;
  } catch (err) {
    api.online = false; api.error = err;
    api.config = { edition: 'local', version: '2019.1.0-local', build: 'local', kinds: ['word','excel','powerpoint','onenote','outlook'], seed_documents: localList().length };
  }
  return api;
}

function localAll() {
  try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {}; } catch (_) { return {}; }
}
function localSaveAll(all) { try { localStorage.setItem(LS_KEY, JSON.stringify(all)); } catch (_) {} }
function localList(kind) {
  const all = localAll();
  return Object.values(all).filter(d => !kind || d.kind === kind).sort((a,b) => String(b.updated_at).localeCompare(String(a.updated_at)));
}
function localMeta(d) {
  const payload = d.payload || {};
  return { schema: 1, id: d.id, kind: d.kind, name: d.name, created_at: d.created_at, updated_at: d.updated_at,
    size: (() => { try { return new Blob([JSON.stringify(payload)]).size; } catch (_) { return 0; } })(), demo: !!d.demo };
}
function localDocId() { return Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b => b.toString(16).padStart(2,'0')).join(''); }

export async function listDocuments(kind = null) {
  if (!api.online) {
    return { documents: localList(kind).map(localMeta), count: localList(kind).length, local: true };
  }
  const q = kind ? ('?kind=' + encodeURIComponent(kind)) : '';
  return fetchJson(API_BASE + '/documents' + q);
}
export async function getDocument(id) {
  if (!api.online) {
    const d = localAll()[id];
    if (!d) throw Object.assign(new Error('not_found'), { status: 404 });
    return { document: d };
  }
  return fetchJson(API_BASE + '/documents/' + encodeURIComponent(id));
}
export async function createDocument(kind, name, payload, demo = false) {
  if (!api.online) {
    const stamp = new Date().toISOString();
    const doc = { schema: 1, format: 'office2019-web', id: localDocId(), kind, name, created_at: stamp, updated_at: stamp, demo, payload };
    const all = localAll(); all[doc.id] = doc; localSaveAll(all);
    return { document: doc };
  }
  return fetchJson(API_BASE + '/documents', { method: 'POST', body: JSON.stringify({ kind, name, payload }) });
}
export async function updateDocument(id, { name, payload } = {}) {
  if (!api.online) {
    const all = localAll(); const d = all[id];
    if (!d) throw Object.assign(new Error('not_found'), { status: 404 });
    if (name != null) d.name = name;
    if (payload != null) d.payload = payload;
    d.updated_at = new Date().toISOString();
    localSaveAll(all);
    return { document: d };
  }
  return fetchJson(API_BASE + '/documents/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify({ name, payload }) });
}
export async function deleteDocument(id) {
  if (!api.online) {
    const all = localAll(); const existed = !!all[id]; delete all[id]; localSaveAll(all);
    return { deleted: existed, id };
  }
  return fetchJson(API_BASE + '/documents/' + encodeURIComponent(id), { method: 'DELETE' });
}
export async function duplicateDocument(id) {
  if (!api.online) {
    const d = localAll()[id]; if (!d) throw Object.assign(new Error('not_found'), { status: 404 });
    return createDocument(d.kind, d.name + ' 副本', d.payload);
  }
  return fetchJson(API_BASE + '/documents/' + encodeURIComponent(id) + '/duplicate', { method: 'POST' });
}

/* 最近使用：只存 {id,kind,name,at}，不存正文 */
export function getRecent() {
  try { return JSON.parse(localStorage.getItem(LS_RECENT) || '[]') || []; } catch (_) { return []; }
}
export function touchRecent(doc) {
  if (!doc || !doc.id) return;
  const list = getRecent().filter(x => x.id !== doc.id);
  list.unshift({ id: doc.id, kind: doc.kind, name: doc.name, at: new Date().toISOString(), local: !api.online });
  localStorage.setItem(LS_RECENT, JSON.stringify(list.slice(0, 12)));
}
export function dropRecent(id) {
  localStorage.setItem(LS_RECENT, JSON.stringify(getRecent().filter(x => x.id !== id)));
}
export async function clearLocalData() {
  localStorage.removeItem(LS_KEY); localStorage.removeItem(LS_RECENT);
}
export async function exportDocument(id, format) {
  const res = await fetch(API_BASE + '/documents/' + encodeURIComponent(id) + '/export?format=' + encodeURIComponent(format), { cache: 'no-store' });
  if (!res.ok) {
    let msg = 'HTTP ' + res.status;
    try { const data = await res.json(); msg = data.message || data.error || msg; } catch (_) {}
    throw new Error(msg);
  }
  return res.blob();
}

export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('read_failed'));
    reader.readAsDataURL(file);
  });
}

export async function importDocument(kind, file) {
  const data = await fileToBase64(file);
  const csrf = await ensureCsrf();
  const headers = { 'Content-Type': 'application/json' };
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const res = await fetch(API_BASE + '/import?kind=' + encodeURIComponent(kind), {
    method: 'POST', headers, credentials: 'same-origin', cache: 'no-store',
    body: JSON.stringify({ filename: file.name, data }),
  });
  let body = null;
  try { body = await res.json(); } catch (_) {}
  if (!res.ok) throw new Error((body && (body.message || body.error)) || ('HTTP ' + res.status));
  return body;
}

export { fetchJson };
