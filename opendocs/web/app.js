'use strict';

(function () {
  const state = {
    user: null,
    device: null,
    csrf: '',
    refreshToken: '',
    cwd: '',
    entries: [],
    sideKind: null,
    healthTimer: null,
  };

  let refreshPromise = null;
  let statusTimer = null;
  let notesModule = null;
  let currentView = 'files';

  function $(id) {
    return document.getElementById(id);
  }

  class ApiError extends Error {
    constructor(status, data, fallback) {
      const code = data && data.error ? String(data.error) : '';
      const message = data && data.message ? String(data.message) : '';
      super(message || code || fallback || ('HTTP ' + status));
      this.name = 'ApiError';
      this.status = status;
      this.code = code;
      this.data = data || {};
    }
  }

  const ERROR_TEXT = {
    invalid_credentials: '用户名或口令错误',
    totp_required: '该账号已启用 TOTP，请输入验证码',
    totp_invalid: 'TOTP 验证码无效',
    rate_limited: '尝试次数过多，请稍后再试',
    csrf_failed: '会话校验失败，请重新登录',
    invalid_token: '会话已过期，请重新登录',
    storage_unavailable: '存储暂不可用',
    invalid_path: '路径不合法',
    conflict: '内容冲突',
    path_conflict: '目标已存在同名项',
    destination_exists: '目标已存在同名项',
    conversion_unavailable: '文档转换服务不可用',
    not_found: '目标不存在',
    file_not_found: '文件不存在',
    block_not_found: '文件块不存在',
    payload_too_large: '内容过大',
    block_too_large: '文件块过大',
  };

  function errorText(err) {
    if (!err) return '请求失败';
    if (err.code && ERROR_TEXT[err.code]) {
      if (err.message && err.message !== err.code && err.message !== ERROR_TEXT[err.code]) {
        return ERROR_TEXT[err.code] + '：' + err.message;
      }
      return ERROR_TEXT[err.code];
    }
    if (err.message) return String(err.message);
    return '请求失败';
  }

  function notify(text, isError) {
    const el = $('status-message');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'status-message' + (isError ? ' error' : '');
    el.setAttribute('role', isError ? 'alert' : 'status');
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(function () {
      el.textContent = '';
      el.className = 'status-message';
      el.setAttribute('role', 'status');
    }, isError ? 10000 : 5000);
  }

  async function tryRefresh() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async function () {
      try {
        // Browser sessions persist the refresh token in an HttpOnly cookie;
        // CLI-style callers may still present refresh_token in the body.
        const payload = state.refreshToken ? { refresh_token: state.refreshToken } : {};
        const data = await request('POST', 'api/v1/auth/refresh', {
          json: payload,
          auth: false,
          retry: false,
        });
        if (data && data.csrf_token) state.csrf = String(data.csrf_token);
        if (data && data.refresh_token) state.refreshToken = String(data.refresh_token);
        return true;
      } catch (err) {
        state.refreshToken = '';
        return false;
      } finally {
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  async function request(method, path, options) {
    const opts = options || {};
    const useAuth = opts.auth !== false;
    const methodUpper = String(method || 'GET').toUpperCase();
    const headers = Object.assign({}, opts.headers || {});
    let body;
    if (Object.prototype.hasOwnProperty.call(opts, 'json')) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.json);
    } else if (opts.body !== undefined) {
      body = opts.body;
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/octet-stream';
    }
    const applyCsrf = function () {
      if (useAuth && ['POST', 'PUT', 'PATCH', 'DELETE'].indexOf(methodUpper) !== -1 && state.csrf) {
        headers['X-CSRF-Token'] = state.csrf;
      }
    };
    applyCsrf();
    const send = function () {
      return fetch(path, {
        method: methodUpper,
        headers: headers,
        body: body,
        credentials: 'same-origin',
        cache: 'no-store',
      });
    };
    let res = await send();
    if (res.status === 401 && useAuth && opts.retry !== false && !opts._refreshed) {
      opts._refreshed = true;
      const refreshed = await tryRefresh();
      if (refreshed) {
        applyCsrf();
        res = await send();
      }
    }
    let data = null;
    const contentType = res.headers.get('content-type') || '';
    if (contentType.indexOf('application/json') !== -1) {
      try {
        data = await res.json();
      } catch (err) {
        data = null;
      }
    } else {
      const text = await res.text();
      if (text) {
        try {
          data = JSON.parse(text);
        } catch (err) {
          data = { message: text };
        }
      }
    }
    if (!res.ok) {
      if (res.status === 401 && useAuth && state.user) {
        handleSessionExpired('会话已过期，请重新登录');
      }
      throw new ApiError(res.status, data, res.statusText);
    }
    return data;
  }

  async function rawFetch(method, path, options) {
    const opts = options || {};
    const useAuth = opts.auth !== false;
    const methodUpper = String(method || 'GET').toUpperCase();
    const headers = Object.assign({}, opts.headers || {});
    if (opts.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/octet-stream';
    }
    const applyCsrf = function () {
      if (useAuth && ['POST', 'PUT', 'PATCH', 'DELETE'].indexOf(methodUpper) !== -1 && state.csrf) {
        headers['X-CSRF-Token'] = state.csrf;
      }
    };
    applyCsrf();
    const send = function () {
      return fetch(path, {
        method: methodUpper,
        headers: headers,
        body: opts.body,
        credentials: 'same-origin',
        cache: 'no-store',
      });
    };
    let res = await send();
    if (res.status === 401 && useAuth && opts.retry !== false && !opts._refreshed) {
      opts._refreshed = true;
      const refreshed = await tryRefresh();
      if (refreshed) {
        applyCsrf();
        res = await send();
      }
    }
    if (res.status === 401 && useAuth && state.user) {
      handleSessionExpired('会话已过期，请重新登录');
    }
    return res;
  }

  function clearAuthState() {
    state.user = null;
    state.device = null;
    state.csrf = '';
    state.refreshToken = '';
    state.cwd = '';
    state.entries = [];
    state.sideKind = null;
  }

  function closeAllDialogs() {
    ['dlg-mkdir', 'dlg-new-word', 'dlg-devices', 'dlg-new-note'].forEach(function (id) {
      const dlg = $(id);
      if (dlg && dlg.open) {
        try {
          dlg.close();
        } catch (err) {
          void err;
        }
      }
    });
  }

  function closeSidePanel() {
    state.sideKind = null;
    const panel = $('side-panel');
    const content = $('side-content');
    const title = $('side-title');
    if (panel) panel.classList.add('hidden');
    if (content) content.textContent = '';
    if (title) title.textContent = '';
  }

  function showLogin(message) {
    closeAllDialogs();
    closeSidePanel();
    if (notesModule && typeof notesModule.reset === 'function') notesModule.reset();
    setAppView('files');
    const appView = $('app-view');
    const loginView = $('login-view');
    if (appView) appView.classList.add('hidden');
    if (loginView) loginView.classList.remove('hidden');
    setLoginError(message || '');
    const usernameInput = $('login-username');
    if (usernameInput) {
      setTimeout(function () {
        try {
          usernameInput.focus();
        } catch (err) {
          void err;
        }
      }, 0);
    }
  }

  function showApp() {
    const appView = $('app-view');
    const loginView = $('login-view');
    if (loginView) loginView.classList.add('hidden');
    if (appView) appView.classList.remove('hidden');
    setLoginError('');
    renderUser();
    closeSidePanel();
    setAppView('files');
  }

  function handleSessionExpired(message) {
    clearAuthState();
    showLogin(message || '会话已过期，请重新登录');
  }

  function renderUser() {
    const el = $('current-user');
    if (!el) return;
    if (!state.user) {
      el.textContent = '';
      return;
    }
    const name = state.user.username ? String(state.user.username) : '';
    el.textContent = '已登录：' + name + (state.user.is_admin ? '（管理员）' : '');
    el.title = name;
  }

  function setLoginError(message) {
    const el = $('login-error');
    if (el) el.textContent = message || '';
  }

  function setLoginBusy(busy) {
    const btn = $('login-submit');
    if (btn) {
      btn.disabled = !!busy;
      btn.textContent = busy ? '登录中…' : '登录';
    }
  }

  function joinPath(dir, name) {
    if (!dir) return name;
    return dir.replace(/\/+$/, '') + '/' + name;
  }

  function validateSegment(name) {
    if (!name) return '名称不能为空';
    if (name === '.' || name === '..') return '名称不合法';
    if (name.indexOf('/') !== -1 || name.indexOf('\\') !== -1) return '名称不能包含斜杠';
    if (/[\u0000-\u001f\u007f]/.test(name)) return '名称包含非法字符';
    if (name.charAt(0) === '.') return '名称不能以 . 开头';
    if (/[ .]$/.test(name)) return '名称不能以空格或点结尾';
    return '';
  }

  function formatBytes(value) {
    const n = Number(value);
    if (!isFinite(n) || n < 0) return '-';
    if (n < 1024) return Math.floor(n) + ' B';
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i += 1;
    }
    return (v >= 10 ? v.toFixed(1) : v.toFixed(2)) + ' ' + units[i];
  }

  function formatTime(value) {
    if (!value) return '-';
    const d = new Date(value);
    if (isNaN(d.getTime())) return String(value);
    try {
      return d.toLocaleString('zh-CN', { hour12: false });
    } catch (err) {
      return String(value);
    }
  }

  function makeEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function makeButton(text, className) {
    const btn = makeEl('button', className || '', text);
    btn.type = 'button';
    return btn;
  }

  function makeLoading(text) {
    return makeEl('p', 'muted', text || '加载中…');
  }

  function entryPathOf(entry) {
    if (entry && typeof entry.path === 'string') return entry.path;
    const name = entry && entry.name ? String(entry.name) : '';
    return joinPath(state.cwd, name);
  }

  function isOfficeName(name) {
    return /\.docx?$/i.test(String(name || ''));
  }

  function isNoteName(name) {
    return /\.(md|markdown)$/i.test(String(name || ''));
  }

  /* ---------- Health ---------- */

  async function loadHealth() {
    const pill = $('status-health');
    const versionEl = $('status-version');
    try {
      const data = await request('GET', 'api/v1/health', { auth: false, retry: false });
      let text = '服务正常';
      let cls = 'ok';
      let title = '';
      if (!data || !data.ok) {
        text = '服务异常';
        cls = 'bad';
      } else if (!data.storage || !data.storage.ok) {
        const reason = data.storage && data.storage.reason ? String(data.storage.reason) : '';
        text = '存储异常' + (reason ? '：' + reason : '');
        cls = 'bad';
      } else {
        text = '存储正常';
        cls = 'ok';
        if (data.storage.root) title = '存储位置：' + String(data.storage.root);
      }
      if (pill) {
        pill.textContent = text;
        pill.className = 'status-pill ' + cls;
        pill.title = title;
      }
      if (versionEl) {
        versionEl.textContent = data && data.version ? '版本 ' + String(data.version) : '';
      }
    } catch (err) {
      if (pill) {
        pill.textContent = '无法连接服务';
        pill.className = 'status-pill bad';
        pill.title = errorText(err);
      }
      if (versionEl) versionEl.textContent = '';
    }
  }

  /* ---------- Files ---------- */

  async function loadFiles(path) {
    const target = path || '';
    try {
      const data = await request('GET', 'api/v1/files?path=' + encodeURIComponent(target));
      state.cwd = data && typeof data.path === 'string' ? data.path : target;
      state.entries = data && Array.isArray(data.entries) ? data.entries : [];
      renderBreadcrumb();
      renderFiles();
    } catch (err) {
      if (err && err.status === 404 && target !== '') {
        notify('目录不存在，已返回根目录', true);
        await loadFiles('');
        return;
      }
      notify('加载目录失败：' + errorText(err), true);
    }
  }

  function renderBreadcrumb() {
    const nav = $('breadcrumb');
    if (!nav) return;
    nav.textContent = '';
    const rootBtn = makeButton('根目录', 'crumb');
    rootBtn.addEventListener('click', function () {
      loadFiles('');
    });
    nav.appendChild(rootBtn);
    const parts = state.cwd ? state.cwd.split('/').filter(Boolean) : [];
    let acc = '';
    parts.forEach(function (part, idx) {
      nav.appendChild(makeEl('span', 'crumb-sep', '/'));
      acc = acc ? acc + '/' + part : part;
      if (idx === parts.length - 1) {
        nav.appendChild(makeEl('span', 'crumb current', part));
      } else {
        const target = acc;
        const btn = makeButton(part, 'crumb');
        btn.addEventListener('click', function () {
          loadFiles(target);
        });
        nav.appendChild(btn);
      }
    });
  }

  function renderFiles() {
    const tbody = $('file-list');
    const empty = $('file-empty');
    if (!tbody) return;
    tbody.textContent = '';
    const entries = state.entries.slice().sort(function (a, b) {
      const ak = a && a.kind === 'folder' ? 0 : 1;
      const bk = b && b.kind === 'folder' ? 0 : 1;
      if (ak !== bk) return ak - bk;
      return String((a && a.name) || '').localeCompare(String((b && b.name) || ''), 'zh-CN');
    });
    if (!entries.length) {
      if (empty) empty.classList.remove('hidden');
      return;
    }
    if (empty) empty.classList.add('hidden');
    entries.forEach(function (entry) {
      const p = entryPathOf(entry);
      const name = (entry && entry.name) ? String(entry.name) : (p ? p.split('/').pop() : '');
      const isFolder = !!entry && entry.kind === 'folder';
      const tr = document.createElement('tr');

      const tdName = document.createElement('td');
      tdName.className = 'name-cell';
      if (isFolder) {
        const btn = makeButton('📁 ' + name, 'link-button');
        btn.title = p;
        btn.addEventListener('click', function () {
          loadFiles(p);
        });
        tdName.appendChild(btn);
      } else {
        const span = makeEl('span', 'file-name', '📄 ' + name);
        span.title = p;
        tdName.appendChild(span);
      }

      const tdSize = makeEl('td', 'size-cell', isFolder ? '-' : formatBytes(entry && entry.size));
      const tdTime = makeEl('td', 'time-cell', formatTime(entry && (entry.updated_at || entry.created_at)));

      const tdActions = document.createElement('td');
      tdActions.className = 'actions-cell';
      if (isFolder) {
        const openBtn = makeButton('打开', 'btn-small');
        openBtn.addEventListener('click', function () {
          loadFiles(p);
        });
        tdActions.appendChild(openBtn);
      } else {
        const dl = makeEl('a', 'btn-small', '下载');
        dl.href = 'api/v1/files/download?path=' + encodeURIComponent(p);
        dl.setAttribute('download', name || 'download');
        tdActions.appendChild(dl);

        const verBtn = makeButton('版本', 'btn-small');
        verBtn.addEventListener('click', function () {
          openVersions(p);
        });
        tdActions.appendChild(verBtn);

        if (isNoteName(name)) {
          const noteBtn = makeButton('打开笔记', 'btn-small primary');
          noteBtn.addEventListener('click', function () {
            openNoteFromFiles(p);
          });
          tdActions.appendChild(noteBtn);
        }

        if (isOfficeName(name)) {
          const editBtn = makeButton('编辑', 'btn-small primary');
          editBtn.addEventListener('click', function () {
            openForEdit(p);
          });
          tdActions.appendChild(editBtn);
        }
      }

      const delBtn = makeButton('删除', 'btn-small danger');
      delBtn.addEventListener('click', function () {
        deleteEntry(p);
      });
      tdActions.appendChild(delBtn);

      tr.appendChild(tdName);
      tr.appendChild(tdSize);
      tr.appendChild(tdTime);
      tr.appendChild(tdActions);
      tbody.appendChild(tr);
    });
  }

  async function handleUploadChange(ev) {
    const input = ev.target;
    const files = Array.prototype.slice.call(input.files || []);
    input.value = '';
    if (!files.length) return;
    let okCount = 0;
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const p = joinPath(state.cwd, file.name);
      try {
        const data = await request('PUT', 'api/v1/files/upload?path=' + encodeURIComponent(p), {
          body: file,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
        if (data && data.status === 'conflict') {
          notify('内容冲突，已保存为：' + (data.conflict_path || p), true);
        } else if (data && data.status === 'unchanged') {
          notify('文件未变化：' + p);
        }
        okCount += 1;
      } catch (err) {
        if (err && err.status === 409) {
          notify('上传冲突：' + (err.data && err.data.conflict_path ? err.data.conflict_path : p), true);
        } else {
          notify('上传失败 ' + file.name + '：' + errorText(err), true);
        }
      }
    }
    if (okCount > 0) {
      await loadFiles(state.cwd);
      notify('上传完成（' + okCount + ' 个文件）');
    }
  }

  async function deleteEntry(path) {
    if (!window.confirm('确定删除“' + path + '”吗？将移入回收站。')) return;
    try {
      await request('POST', 'api/v1/files/delete', { json: { path: path } });
      notify('已移入回收站：' + path);
      await loadFiles(state.cwd);
      if (state.sideKind === 'trash') await loadTrash();
    } catch (err) {
      notify('删除失败：' + errorText(err), true);
    }
  }

  /* ---------- New folder dialog ---------- */

  function openMkdirDialog() {
    if (!state.user) return;
    const dlg = $('dlg-mkdir');
    $('mkdir-name').value = '';
    $('mkdir-error').textContent = '';
    if (dlg && !dlg.open) dlg.showModal();
    const input = $('mkdir-name');
    setTimeout(function () {
      try {
        input.focus();
      } catch (err) {
        void err;
      }
    }, 0);
  }

  async function handleMkdirSubmit(ev) {
    ev.preventDefault();
    const name = $('mkdir-name').value.trim();
    const errorEl = $('mkdir-error');
    const invalid = validateSegment(name);
    if (invalid) {
      errorEl.textContent = invalid;
      return;
    }
    const path = joinPath(state.cwd, name);
    const okBtn = $('mkdir-ok');
    okBtn.disabled = true;
    errorEl.textContent = '';
    try {
      await request('POST', 'api/v1/files/mkdir', { json: { path: path } });
      $('dlg-mkdir').close();
      notify('已创建文件夹：' + path);
      await loadFiles(state.cwd);
    } catch (err) {
      errorEl.textContent = errorText(err);
    } finally {
      okBtn.disabled = false;
    }
  }

  /* ---------- Office docs ---------- */

  function openOfficeWindow(win, url) {
    if (!url) {
      if (win) {
        try {
          win.close();
        } catch (err) {
          void err;
        }
      }
      notify('服务器未返回编辑地址', true);
      return;
    }
    if (win) {
      try {
        win.opener = null;
      } catch (err) {
        void err;
      }
      win.location.href = url;
    } else {
      notify('弹窗被浏览器拦截，请允许弹窗后重试', true);
    }
  }

  function openNewWordDialog() {
    if (!state.user) return;
    const dlg = $('dlg-new-word');
    $('new-word-name').value = '';
    $('new-word-error').textContent = '';
    if (dlg && !dlg.open) dlg.showModal();
    const input = $('new-word-name');
    setTimeout(function () {
      try {
        input.focus();
      } catch (err) {
        void err;
      }
    }, 0);
  }

  async function handleNewWordSubmit(ev) {
    ev.preventDefault();
    let name = $('new-word-name').value.trim();
    const errorEl = $('new-word-error');
    if (name && !/\.docx$/i.test(name)) name += '.docx';
    const invalid = validateSegment(name);
    if (invalid) {
      errorEl.textContent = invalid;
      return;
    }
    const path = joinPath(state.cwd, name);
    const okBtn = $('new-word-ok');
    okBtn.disabled = true;
    errorEl.textContent = '';
    const win = window.open('', '_blank');
    try {
      const data = await request('POST', 'api/v1/docs/new', { json: { path: path } });
      $('dlg-new-word').close();
      openOfficeWindow(win, data && data.office_url);
      notify('已创建并打开：' + (data && data.file_path ? data.file_path : path));
      await loadFiles(state.cwd);
    } catch (err) {
      if (win) {
        try {
          win.close();
        } catch (closeErr) {
          void closeErr;
        }
      }
      errorEl.textContent = errorText(err);
    } finally {
      okBtn.disabled = false;
    }
  }

  async function openForEdit(path) {
    const win = window.open('', '_blank');
    try {
      const data = await request('POST', 'api/v1/docs/open', { json: { path: path } });
      openOfficeWindow(win, data && data.office_url);
      if (data && data.converted) {
        notify('已将 .doc 转换为 ' + (data.file_path || path) + ' 并打开');
      } else {
        notify('已打开编辑器：' + path);
      }
      await loadFiles(state.cwd);
    } catch (err) {
      if (win) {
        try {
          win.close();
        } catch (closeErr) {
          void closeErr;
        }
      }
      notify('打开文档失败：' + errorText(err), true);
    }
  }

  /* ---------- Side panel: versions / trash ---------- */

  function openSidePanel(title, kind) {
    state.sideKind = kind;
    $('side-title').textContent = title;
    $('side-content').textContent = '';
    $('side-panel').classList.remove('hidden');
  }

  async function openVersions(path) {
    openSidePanel('版本历史', 'versions');
    const content = $('side-content');
    content.appendChild(makeEl('p', 'muted break', path));
    content.appendChild(makeLoading());
    try {
      const data = await request('GET', 'api/v1/files/versions?path=' + encodeURIComponent(path));
      if (state.sideKind !== 'versions') return;
      content.textContent = '';
      const head = makeEl('p', 'muted small break', '文件：' + path);
      content.appendChild(head);
      const versions = data && Array.isArray(data.versions) ? data.versions : [];
      if (!versions.length) {
        content.appendChild(makeEl('p', 'muted', '暂无版本记录'));
        return;
      }
      versions.forEach(function (v) {
        const row = makeEl('div', 'version-row');
        const info = document.createElement('div');
        const line1 = makeEl('div', '', 'v' + String(v.seq) + (v.current ? '（当前版本）' : ''));
        const metaParts = [
          formatBytes(v.size),
          formatTime(v.created_at),
          v.source ? String(v.source) : '',
          v.device_id ? String(v.device_id) : '',
        ].filter(Boolean);
        const line2 = makeEl('div', 'muted small', metaParts.join(' · '));
        info.appendChild(line1);
        info.appendChild(line2);
        row.appendChild(info);

        const actions = makeEl('div', 'side-actions');
        if (v.id) {
          const dl = makeEl('a', 'btn-small', '下载');
          dl.href = 'api/v1/files/download?path=' + encodeURIComponent(path) +
            '&version=' + encodeURIComponent(v.id);
          dl.setAttribute('download', path.split('/').pop() || 'download');
          actions.appendChild(dl);
          const restoreBtn = makeButton(v.current ? '当前版本' : '恢复', 'btn-small' + (v.current ? '' : ' primary'));
          restoreBtn.disabled = !!v.current;
          restoreBtn.addEventListener('click', function () {
            restoreVersion(path, v.id);
          });
          actions.appendChild(restoreBtn);
        }
        row.appendChild(actions);
        content.appendChild(row);
      });
    } catch (err) {
      if (state.sideKind !== 'versions') return;
      content.textContent = '';
      content.appendChild(makeEl('p', 'error', '加载版本失败：' + errorText(err)));
    }
  }

  async function restoreVersion(path, versionId) {
    if (!versionId) return;
    if (!window.confirm('确定将该文件恢复到所选历史版本吗？')) return;
    try {
      await request('POST', 'api/v1/files/restore', { json: { path: path, version_id: versionId } });
      notify('已恢复版本：' + path);
      await loadFiles(state.cwd);
      await openVersions(path);
    } catch (err) {
      notify('恢复版本失败：' + errorText(err), true);
    }
  }

  async function openTrash() {
    openSidePanel('回收站', 'trash');
    await loadTrash();
  }

  async function loadTrash() {
    if (state.sideKind !== 'trash') return;
    const content = $('side-content');
    content.textContent = '';
    content.appendChild(makeLoading());
    try {
      const data = await request('GET', 'api/v1/trash');
      if (state.sideKind !== 'trash') return;
      const items = data && Array.isArray(data.items) ? data.items : [];
      content.textContent = '';

      const toolbar = makeEl('div', 'side-actions');
      const restoreAllBtn = makeButton('恢复全部', 'btn-small');
      restoreAllBtn.disabled = items.length === 0;
      restoreAllBtn.addEventListener('click', restoreAllTrash);
      const purgeAllBtn = makeButton('清空回收站', 'btn-small danger');
      purgeAllBtn.disabled = items.length === 0;
      purgeAllBtn.addEventListener('click', purgeAllTrash);
      toolbar.appendChild(restoreAllBtn);
      toolbar.appendChild(purgeAllBtn);
      content.appendChild(toolbar);

      if (!items.length) {
        content.appendChild(makeEl('p', 'muted', '回收站为空'));
        return;
      }

      const groups = new Map();
      items.forEach(function (item) {
        const key = item.batch_id ? 'batch:' + item.batch_id : 'path:' + String(item.path || '');
        if (!groups.has(key)) {
          groups.set(key, { batchId: item.batch_id || '', items: [] });
        }
        groups.get(key).items.push(item);
      });

      groups.forEach(function (group) {
        const box = makeEl('div', 'trash-group');
        const head = makeEl('div', 'trash-head');
        const first = group.items[0] || {};
        const meta = makeEl('span', 'muted small',
          formatTime(first.deleted_at) + (group.batchId ? ' · 批次 ' + group.batchId.slice(0, 8) : ''));
        head.appendChild(meta);
        if (group.batchId) {
          const restoreBatchBtn = makeButton('恢复本批', 'btn-small');
          restoreBatchBtn.addEventListener('click', function () {
            trashRestore({ batch_id: group.batchId });
          });
          const purgeBatchBtn = makeButton('彻底删除本批', 'btn-small danger');
          purgeBatchBtn.addEventListener('click', function () {
            purgeBatch(group.batchId);
          });
          head.appendChild(restoreBatchBtn);
          head.appendChild(purgeBatchBtn);
        }
        box.appendChild(head);

        group.items.forEach(function (item) {
          const row = makeEl('div', 'trash-row');
          const info = document.createElement('div');
          const isFolder = item.kind === 'folder';
          const label = (isFolder ? '📁 ' : '📄 ') + String(item.path || item.name || '');
          info.appendChild(makeEl('div', '', label));
          const sub = (isFolder ? '文件夹' : formatBytes(item.size)) +
            (item.deleted_at ? ' · ' + formatTime(item.deleted_at) : '');
          info.appendChild(makeEl('div', 'muted small', sub));
          row.appendChild(info);

          const restoreBtn = makeButton('恢复', 'btn-small');
          restoreBtn.addEventListener('click', function () {
            trashRestore({ path: item.path });
          });
          row.appendChild(restoreBtn);
          box.appendChild(row);
        });
        content.appendChild(box);
      });
    } catch (err) {
      if (state.sideKind !== 'trash') return;
      content.textContent = '';
      content.appendChild(makeEl('p', 'error', '加载回收站失败：' + errorText(err)));
    }
  }

  async function trashRestore(payload) {
    try {
      const data = await request('POST', 'api/v1/trash/restore', { json: payload });
      const count = data && Array.isArray(data.restored) ? data.restored.length : 0;
      notify('已恢复 ' + count + ' 项');
      await loadFiles(state.cwd);
      await loadTrash();
    } catch (err) {
      notify('恢复失败：' + errorText(err), true);
    }
  }

  async function restoreAllTrash() {
    try {
      const data = await request('GET', 'api/v1/trash');
      const items = data && Array.isArray(data.items) ? data.items : [];
      if (!items.length) return;
      if (!window.confirm('确定恢复回收站中的全部 ' + items.length + ' 项吗？')) return;
      const done = new Set();
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const key = item.batch_id ? 'batch:' + item.batch_id : 'path:' + String(item.path || '');
        if (done.has(key)) continue;
        done.add(key);
        if (item.batch_id) {
          await request('POST', 'api/v1/trash/restore', { json: { batch_id: item.batch_id } });
        } else {
          await request('POST', 'api/v1/trash/restore', { json: { path: item.path } });
        }
      }
      notify('已恢复回收站全部项目');
      await loadFiles(state.cwd);
      await loadTrash();
    } catch (err) {
      notify('恢复失败：' + errorText(err), true);
    }
  }

  async function purgeAllTrash() {
    if (!window.confirm('确定清空回收站吗？此操作不可恢复。')) return;
    try {
      const data = await request('POST', 'api/v1/trash/purge', { json: { all: true } });
      notify('已彻底删除 ' + (data && data.purged ? String(data.purged) : '0') + ' 项');
      await loadTrash();
    } catch (err) {
      notify('清空回收站失败：' + errorText(err), true);
    }
  }

  async function purgeBatch(batchId) {
    if (!batchId) return;
    if (!window.confirm('确定彻底删除该批次吗？此操作不可恢复。')) return;
    try {
      await request('POST', 'api/v1/trash/purge', { json: { batch_id: batchId } });
      notify('已彻底删除该批次');
      await loadTrash();
    } catch (err) {
      notify('彻底删除失败：' + errorText(err), true);
    }
  }

  /* ---------- Devices ---------- */

  async function openDevices() {
    if (!state.user) return;
    const dlg = $('dlg-devices');
    $('devices-current').textContent = '当前用户：' +
      (state.user.username ? String(state.user.username) : '');
    $('devices-list').textContent = '';
    if (dlg && !dlg.open) dlg.showModal();
    await loadDevices();
  }

  async function loadDevices() {
    const list = $('devices-list');
    if (!list) return;
    list.textContent = '';
    list.appendChild(makeLoading());
    try {
      const data = await request('GET', 'api/v1/devices');
      list.textContent = '';
      const devices = data && Array.isArray(data.devices) ? data.devices : [];
      const currentId = state.device && state.device.id ? String(state.device.id) : '';
      if (!devices.length) {
        list.appendChild(makeEl('p', 'muted', '暂无设备'));
        return;
      }
      devices.forEach(function (dev) {
        const row = makeEl('div', 'device-row');
        const info = document.createElement('div');
        const isCurrent = dev.id && String(dev.id) === currentId;
        info.appendChild(makeEl('div', '', (dev.name ? String(dev.name) : '未命名设备') +
          (isCurrent ? '（当前设备）' : '')));
        const metaParts = [];
        if (dev.platform) metaParts.push(String(dev.platform));
        if (dev.client) metaParts.push(String(dev.client));
        if (dev.last_seen_at) metaParts.push('最近活跃 ' + formatTime(dev.last_seen_at));
        const active = dev.active !== undefined ? !!dev.active : !dev.revoked_at;
        metaParts.push(dev.revoked_at || !active ? '已注销' : '活动');
        info.appendChild(makeEl('div', 'muted small', metaParts.join(' · ')));
        row.appendChild(info);

        if (active && !isCurrent && dev.id) {
          const logoutBtn = makeButton('远程登出', 'btn-small danger');
          logoutBtn.addEventListener('click', function () {
            revokeDevice(dev);
          });
          row.appendChild(logoutBtn);
        } else if (active && isCurrent) {
          row.appendChild(makeEl('span', 'muted small', '当前'));
        }
        list.appendChild(row);
      });
    } catch (err) {
      list.textContent = '';
      list.appendChild(makeEl('p', 'error', '加载设备失败：' + errorText(err)));
    }
  }

  async function revokeDevice(dev) {
    const id = dev && dev.id ? String(dev.id) : '';
    if (!id) return;
    const name = dev.name ? String(dev.name) : id;
    if (!window.confirm('确定远程登出设备“' + name + '”吗？')) return;
    try {
      await request('DELETE', 'api/v1/devices/' + encodeURIComponent(id));
      notify('已远程登出：' + name);
      await loadDevices();
    } catch (err) {
      notify('远程登出失败：' + errorText(err), true);
    }
  }

  /* ---------- Auth flows ---------- */

  function handleLoginError(err) {
    if (err && err.code === 'totp_required') {
      setLoginError(errorText(err));
      const totpInput = $('login-totp');
      if (totpInput) totpInput.focus();
      return;
    }
    setLoginError(errorText(err));
  }

  async function handleLoginSubmit(ev) {
    ev.preventDefault();
    const username = $('login-username').value.trim();
    const password = $('login-password').value;
    const totp = $('login-totp').value.trim();
    const deviceName = $('login-device').value.trim();
    if (!username || !password) {
      setLoginError('请输入用户名和口令');
      return;
    }
    setLoginError('');
    setLoginBusy(true);
    try {
      const payload = {
        username: username,
        password: password,
        device_name: deviceName,
        platform: (navigator.platform || ''),
        client: 'web',
      };
      if (totp) payload.totp = totp;
      const data = await request('POST', 'api/v1/auth/login', {
        json: payload,
        auth: false,
        retry: false,
      });
      state.user = data && data.user ? data.user : null;
      state.device = data && data.device ? data.device : null;
      state.csrf = data && data.csrf_token ? String(data.csrf_token) : '';
      state.refreshToken = data && data.refresh_token ? String(data.refresh_token) : '';
      $('login-password').value = '';
      $('login-totp').value = '';
      showApp();
      await Promise.allSettled([loadFiles(''), loadHealth()]);
    } catch (err) {
      handleLoginError(err);
    } finally {
      setLoginBusy(false);
    }
  }

  async function restoreSession() {
    try {
      // 401 triggers a cookie-based refresh and one retry (the refresh token
      // lives in an HttpOnly cookie, so page reloads keep working past access TTL).
      const data = await request('GET', 'api/v1/auth/me');
      if (!data || !data.user) throw new Error('invalid session');
      state.user = data.user;
      state.device = data.device || null;
      state.csrf = data.csrf_token ? String(data.csrf_token) : '';
      state.refreshToken = '';
      showApp();
      await Promise.allSettled([loadFiles(''), loadHealth()]);
    } catch (err) {
      clearAuthState();
      showLogin('');
    }
  }

  async function handleLogout() {
    try {
      await request('POST', 'api/v1/auth/logout', { json: {} });
    } catch (err) {
      void err;
    }
    clearAuthState();
    showLogin('');
  }

  /* ---------- Theme ---------- */

  function toggleTheme() {
    const root = document.documentElement;
    let current = root.getAttribute('data-theme');
    if (!current) {
      current = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
        ? 'dark' : 'light';
    }
    const next = current === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    if (notesModule && typeof notesModule.onThemeChange === 'function') notesModule.onThemeChange();
  }

  /* ---------- Views / notes bridge ---------- */

  function setAppView(view) {
    const next = view === 'notes' || view === 'graph' ? view : 'files';
    const prev = currentView;
    currentView = next;
    const viewIds = { files: 'files-view', notes: 'notes-view', graph: 'graph-view' };
    Object.keys(viewIds).forEach(function (key) {
      const el = $(viewIds[key]);
      if (el) el.classList.toggle('hidden', key !== next);
    });
    const navItems = [
      ['files', 'btn-view-files'],
      ['notes', 'btn-view-notes'],
      ['graph', 'btn-view-graph'],
    ];
    navItems.forEach(function (item) {
      const btn = $(item[1]);
      if (!btn) return;
      const active = item[0] === next;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    if (notesModule && typeof notesModule.enter === 'function') notesModule.enter(next);
    if (next === 'files' && prev !== 'files' && state.user) {
      loadFiles(state.cwd);
    }
  }

  function openNoteFromFiles(path) {
    if (!path) return;
    setAppView('notes');
    if (notesModule && typeof notesModule.openNote === 'function') notesModule.openNote(path);
  }

  /* ---------- Bindings / bootstrap ---------- */

  function bindEvents() {
    const loginForm = $('login-form');
    if (loginForm) loginForm.addEventListener('submit', handleLoginSubmit);

    const logoutBtn = $('btn-logout');
    if (logoutBtn) logoutBtn.addEventListener('click', handleLogout);

    const viewButtons = [
      ['btn-view-files', 'files'],
      ['btn-view-notes', 'notes'],
      ['btn-view-graph', 'graph'],
    ];
    viewButtons.forEach(function (pair) {
      const btn = $(pair[0]);
      if (btn) {
        btn.addEventListener('click', function () {
          setAppView(pair[1]);
        });
      }
    });

    const refreshBtn = $('btn-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', function () {
        if (currentView === 'notes' || currentView === 'graph') {
          if (notesModule && typeof notesModule.enter === 'function') notesModule.enter(currentView);
        } else {
          loadFiles(state.cwd);
        }
        loadHealth();
        const devDlg = $('dlg-devices');
        if (devDlg && devDlg.open) loadDevices();
      });
    }

    const newWordBtn = $('btn-new-word');
    if (newWordBtn) newWordBtn.addEventListener('click', openNewWordDialog);

    const mkdirBtn = $('btn-mkdir');
    if (mkdirBtn) mkdirBtn.addEventListener('click', openMkdirDialog);

    const uploadInput = $('file-upload');
    if (uploadInput) uploadInput.addEventListener('change', handleUploadChange);

    const trashBtn = $('btn-trash');
    if (trashBtn) trashBtn.addEventListener('click', openTrash);

    const devicesBtn = $('btn-devices');
    if (devicesBtn) devicesBtn.addEventListener('click', openDevices);

    const themeBtn = $('btn-theme');
    if (themeBtn) themeBtn.addEventListener('click', toggleTheme);

    const sideClose = $('side-close');
    if (sideClose) sideClose.addEventListener('click', closeSidePanel);

    const mkdirForm = $('form-mkdir');
    if (mkdirForm) mkdirForm.addEventListener('submit', handleMkdirSubmit);
    const mkdirCancel = $('mkdir-cancel');
    if (mkdirCancel) {
      mkdirCancel.addEventListener('click', function () {
        const dlg = $('dlg-mkdir');
        if (dlg) dlg.close();
      });
    }

    const newWordForm = $('form-new-word');
    if (newWordForm) newWordForm.addEventListener('submit', handleNewWordSubmit);
    const newWordCancel = $('new-word-cancel');
    if (newWordCancel) {
      newWordCancel.addEventListener('click', function () {
        const dlg = $('dlg-new-word');
        if (dlg) dlg.close();
      });
    }

    const devicesClose = $('devices-close');
    if (devicesClose) {
      devicesClose.addEventListener('click', function () {
        const dlg = $('dlg-devices');
        if (dlg) dlg.close();
      });
    }
  }

  function init() {
    if (window.OpenDocsNotes && typeof window.OpenDocsNotes.init === 'function') {
      notesModule = window.OpenDocsNotes.init({
        request: request,
        rawFetch: rawFetch,
        notify: notify,
        errorText: errorText,
        state: state,
        loadFiles: loadFiles,
        switchView: setAppView,
        isNoteName: isNoteName,
        formatTime: formatTime,
        formatBytes: formatBytes,
      });
    }
    bindEvents();
    restoreSession();
    loadHealth();
    state.healthTimer = setInterval(loadHealth, 30000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
