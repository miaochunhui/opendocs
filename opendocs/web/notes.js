'use strict';

(function () {
  const GRAPH_PALETTE = [
    '#e05252', '#e0a252', '#d9a441', '#7bc96f',
    '#4ec9b0', '#5aa9e6', '#9a7bea', '#e07bc9',
  ];
  const GOLDEN_ANGLE = 2.399963229728653;

  let api = null;
  let activeView = 'files';
  let indexData = null;
  let indexError = '';
  let indexPromise = null;
  let notesByPath = new Map();
  let notesByPathLower = new Map();
  let graphNodesLower = new Map();
  let currentPath = '';
  let currentNote = null;
  let currentContent = '';
  let currentVersionId = '';
  let currentMeta = null;
  let currentAnchors = new Map();
  let noteLoading = false;
  let editMode = false;
  let editDirty = false;
  let saveBusy = false;
  let openSeq = 0;
  let listQuery = '';
  let graphController = null;
  let notesModuleApi = null;
  const NOTES_SORT_OPTIONS = [
    { id: 'name_asc', label: '文件名 (A-Z)', field: 'name', dir: 1 },
    { id: 'name_desc', label: '文件名 (Z-A)', field: 'name', dir: -1 },
    { id: 'mtime_desc', label: '编辑时间 (从新到旧)', field: 'updated', dir: -1 },
    { id: 'mtime_asc', label: '编辑时间 (从旧到新)', field: 'updated', dir: 1 },
    { id: 'ctime_desc', label: '创建时间 (从新到旧)', field: 'created', dir: -1 },
    { id: 'ctime_asc', label: '创建时间 (从旧到新)', field: 'created', dir: 1 },
  ];
  const NOTES_SORT_COOKIE = 'opendocs_notes_sort';
  function readSortPreference() {
    try {
      const parts = String(document.cookie || '').split(';');
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        const idx = part.indexOf('=');
        if (idx > 0 && part.slice(0, idx).trim() === NOTES_SORT_COOKIE) {
          return decodeURIComponent(part.slice(idx + 1).trim());
        }
      }
    } catch (err) {
      void err;
    }
    return '';
  }

  function saveSortPreference(mode) {
    try {
      document.cookie = NOTES_SORT_COOKIE + '=' + encodeURIComponent(mode) + '; Path=/; Max-Age=31536000; SameSite=Lax';
    } catch (err) {
      void err;
    }
  }

  let notesSortMode = (function () {
    const saved = readSortPreference();
    if (saved && NOTES_SORT_OPTIONS.some(function (option) { return option.id === saved; })) return saved;
    return 'mtime_desc';
  })();

  function currentSortOption() {
    return NOTES_SORT_OPTIONS.find(function (option) { return option.id === notesSortMode; }) || NOTES_SORT_OPTIONS[2];
  }

  function compareNotesForList(a, b) {
    const option = currentSortOption();
    let av;
    let bv;
    if (option.field === 'name') {
      av = String((a && (a.title || basename(a.path))) || '');
      bv = String((b && (b.title || basename(b.path))) || '');
      const nameCmp = av.localeCompare(bv, 'zh-CN', { numeric: true, sensitivity: 'base' });
      if (nameCmp !== 0) return nameCmp * option.dir;
    } else if (option.field === 'updated') {
      av = String((a && a.updated_at) || '');
      bv = String((b && b.updated_at) || '');
      if (av !== bv) return (av < bv ? -1 : 1) * option.dir;
    } else {
      av = String((a && (a.created_at || a.updated_at)) || '');
      bv = String((b && (b.created_at || b.updated_at)) || '');
      if (av !== bv) return (av < bv ? -1 : 1) * option.dir;
    }
    const titleCmp = String((a && a.title) || '').localeCompare(String((b && b.title) || ''), 'zh-CN', { numeric: true, sensitivity: 'base' });
    if (titleCmp !== 0) return titleCmp;
    return String((a && a.path) || '').localeCompare(String((b && b.path) || ''), 'zh-CN', { numeric: true, sensitivity: 'base' });
  }

  function syncSortUi() {
    const btn = $('notes-sort-btn');
    const menu = $('notes-sort-menu');
    const option = currentSortOption();
    if (btn) {
      btn.title = '排序方式：' + option.label;
      btn.setAttribute('aria-label', '排序方式：' + option.label);
    }
    if (menu) {
      Array.prototype.forEach.call(menu.querySelectorAll('[data-sort]'), function (item) {
        item.setAttribute('aria-checked', item.getAttribute('data-sort') === notesSortMode ? 'true' : 'false');
      });
    }
  }

  function setSortMenuOpen(open) {
    const menu = $('notes-sort-menu');
    const btn = $('notes-sort-btn');
    if (!menu || !btn) return;
    const next = open === undefined ? menu.classList.contains('hidden') : !!open;
    menu.classList.toggle('hidden', !next);
    btn.setAttribute('aria-expanded', next ? 'true' : 'false');
  }

  function setNotesSortMode(mode) {
    if (!NOTES_SORT_OPTIONS.some(function (option) { return option.id === mode; })) return;
    notesSortMode = mode;
    saveSortPreference(mode);
    syncSortUi();
    setSortMenuOpen(false);
    renderNoteList();
  }

  function bindSortMenuEvents() {
    const btn = $('notes-sort-btn');
    const menu = $('notes-sort-menu');
    if (btn) {
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        setSortMenuOpen();
      });
      btn.addEventListener('keydown', function (ev) {
        if (ev.key === 'ArrowDown') {
          ev.preventDefault();
          setSortMenuOpen(true);
          const first = menu && menu.querySelector('[data-sort]');
          if (first) first.focus();
        }
      });
    }
    if (menu) {
      menu.addEventListener('click', function (ev) {
        const target = ev.target && ev.target.closest ? ev.target.closest('[data-sort]') : null;
        if (!target) return;
        setNotesSortMode(String(target.getAttribute('data-sort') || ''));
      });
      menu.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          setSortMenuOpen(false);
          if (btn) btn.focus();
        }
      });
    }
    document.addEventListener('click', function (ev) {
      if (!menu || menu.classList.contains('hidden')) return;
      const wrap = menu.parentElement;
      if (wrap && ev.target && wrap.contains(ev.target)) return;
      setSortMenuOpen(false);
    });
    syncSortUi();
  }

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function button(className, text, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    if (className) btn.className = className;
    if (text !== undefined && text !== null) btn.textContent = String(text);
    if (onClick) {
      btn.addEventListener('click', function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        onClick(ev);
      });
    }
    return btn;
  }

  function basename(path) {
    const parts = String(path || '').split('/');
    return parts[parts.length - 1] || '';
  }

  function dirname(path) {
    const text = String(path || '');
    const idx = text.lastIndexOf('/');
    return idx === -1 ? '' : text.slice(0, idx);
  }

  function isNoteExtName(name) {
    return /\.(md|markdown)$/i.test(String(name || ''));
  }

  function isImagePath(path) {
    return /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(String(path || ''));
  }

  function safeDecode(value) {
    const text = String(value == null ? '' : value);
    try {
      return decodeURIComponent(text);
    } catch (err) {
      return text;
    }
  }

  function normalizeRelPath(path) {
    const out = [];
    const parts = String(path || '').replace(/\\/g, '/').split('/');
    for (let i = 0; i < parts.length; i += 1) {
      const seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (!out.length) return '';
        out.pop();
        continue;
      }
      out.push(seg);
    }
    return out.join('/');
  }

  function shortVersion(value) {
    const text = String(value || '');
    return text ? text.slice(0, 8) : '未知';
  }

  function slugifyHeading(text) {
    const raw = String(text || '').trim().toLowerCase();
    const slug = raw
      .replace(/[`*_~]/g, '')
      .replace(/[^\w\u3400-\u9fff\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    return slug || 'section';
  }

  function hashString(text) {
    const value = String(text == null ? '' : text);
    let hash = 2166136261;
    for (let i = 0; i < value.length; i += 1) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  function stripFrontmatter(source) {
    const text = String(source == null ? '' : source).replace(/\r\n?/g, '\n');
    const match = /^---\n[\s\S]*?\n---(?:\n|$)/.exec(text);
    if (!match) return text;
    return text.slice(match[0].length);
  }

  function setNotesStatus(text, isError) {
    const status = $('notes-status');
    if (!status) return;
    status.textContent = text || '';
    status.className = 'notes-status small ' + (isError ? 'error' : 'muted');
  }

  function updateToolbar() {
    const editBtn = $('notes-edit-btn');
    const previewBtn = $('notes-preview-btn');
    const saveBtn = $('notes-save-btn');
    const cancelBtn = $('notes-cancel-btn');
    if (!editBtn || !previewBtn || !saveBtn || !cancelBtn) return;
    const hasNote = !!currentPath;
    if (!hasNote) {
      editBtn.classList.add('hidden');
      previewBtn.classList.add('hidden');
      saveBtn.classList.add('hidden');
      cancelBtn.classList.add('hidden');
      return;
    }
    editBtn.classList.toggle('hidden', editMode);
    previewBtn.classList.toggle('hidden', false);
    saveBtn.classList.toggle('hidden', !editMode);
    cancelBtn.classList.toggle('hidden', !editMode);
    editBtn.disabled = noteLoading || saveBusy;
    previewBtn.disabled = noteLoading || saveBusy || !editMode;
    saveBtn.disabled = noteLoading || saveBusy;
    cancelBtn.disabled = saveBusy;
    saveBtn.textContent = saveBusy ? '保存中…' : '保存';
  }

  /* ---------- Index and lookups ---------- */

  function normalizeIndex(data) {
    const src = data && typeof data === 'object' ? data : {};
    const notes = Array.isArray(src.notes) ? src.notes : [];
    const graph = src.graph && typeof src.graph === 'object' ? src.graph : {};
    const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    const edges = Array.isArray(graph.edges) ? graph.edges : [];
    const unresolved = Array.isArray(src.unresolved) ? src.unresolved : [];
    const stats = src.stats && typeof src.stats === 'object' ? src.stats : {};
    return {
      version: src.version || 1,
      stats: stats,
      notes: notes,
      graph: { nodes: nodes, edges: edges },
      unresolved: unresolved,
    };
  }

  function rebuildMaps() {
    notesByPath = new Map();
    notesByPathLower = new Map();
    graphNodesLower = new Map();
    if (!indexData) return;
    indexData.notes.forEach(function (note) {
      if (!note || !note.path) return;
      const path = String(note.path);
      notesByPath.set(path, note);
      notesByPathLower.set(path.toLowerCase(), note);
    });
    indexData.graph.nodes.forEach(function (node) {
      if (!node) return;
      const path = String(node.path || node.id || '');
      if (!path) return;
      graphNodesLower.set(path.toLowerCase(), node);
    });
  }

  function findNoteByPath(path) {
    const key = String(path || '');
    if (!key) return null;
    return notesByPath.get(key) || notesByPathLower.get(key.toLowerCase()) || null;
  }

  function findNoteForTarget(path) {
    const note = findNoteByPath(path);
    if (note) return note;
    const lower = String(path || '').toLowerCase();
    const nodes = indexData ? indexData.graph.nodes : [];
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (node && node.kind === 'note' && String(node.path || node.id || '').toLowerCase() === lower) {
        return findNoteByPath(node.path || node.id);
      }
    }
    return null;
  }

  function nodeInfoFromNode(node) {
    if (!node) return null;
    const path = String(node.path || node.id || '');
    if (!path) return null;
    const kind = node.kind === 'attachment' ? 'attachment' : (node.kind === 'note' ? 'note' : (isNoteExtName(path) ? 'note' : 'attachment'));
    return {
      path: path,
      kind: kind,
      title: String(node.title || basename(path)),
    };
  }

  function nodeInfoForPath(path) {
    const key = String(path || '').toLowerCase();
    if (!key) return null;
    const note = notesByPathLower.get(key);
    if (note) {
      return { path: String(note.path), kind: 'note', title: String(note.title || basename(note.path)) };
    }
    const node = graphNodesLower.get(key);
    if (node) return nodeInfoFromNode(node);
    return null;
  }

  function preferMatch(aPath, bPath, sameDir) {
    const aSame = sameDir && dirname(aPath) === sameDir ? 0 : 1;
    const bSame = sameDir && dirname(bPath) === sameDir ? 0 : 1;
    if (aSame !== bSame) return aSame - bSame;
    const aLower = String(aPath).toLowerCase();
    const bLower = String(bPath).toLowerCase();
    if (aLower.length !== bLower.length) return aLower.length - bLower.length;
    return aLower < bLower ? -1 : (aLower > bLower ? 1 : 0);
  }

  function resolveTargetPath(sourcePath, target) {
    let clean = String(target || '').trim().replace(/^<|>$/g, '');
    if (!clean) {
      const self = nodeInfoForPath(sourcePath);
      return self;
    }
    clean = clean.replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) return null;
    const dir = dirname(sourcePath || '');
    const candidates = [];
    if (clean.charAt(0) === '/') {
      const rooted = normalizeRelPath(clean.replace(/^\/+/, ''));
      if (rooted) candidates.push(rooted);
    } else {
      if (dir) {
        const rel = normalizeRelPath(dir + '/' + clean);
        if (rel) candidates.push(rel);
      }
      const rooted = normalizeRelPath(clean);
      if (rooted) candidates.push(rooted);
    }
    const expanded = [];
    candidates.forEach(function (candidate) {
      const variants = [candidate];
      if (!isNoteExtName(candidate)) {
        variants.push(candidate + '.md');
        variants.push(candidate + '.markdown');
      }
      variants.forEach(function (variant) {
        if (expanded.indexOf(variant) === -1) expanded.push(variant);
      });
    });
    for (let i = 0; i < expanded.length; i += 1) {
      const info = nodeInfoForPath(expanded[i]);
      if (info) return info;
    }
    const targetBase = basename(clean);
    if (!targetBase) return null;
    const targetLower = targetBase.toLowerCase();
    const hasExt = /\.[^./]+$/.test(targetBase);
    const cleanLower = clean.toLowerCase();
    const wantNoteExt = isNoteExtName(clean);

    if (hasExt && !wantNoteExt) {
      const nodes = indexData ? indexData.graph.nodes : [];
      const matches = [];
      nodes.forEach(function (node) {
        if (!node) return;
        const path = String(node.path || node.id || '');
        const lower = path.toLowerCase();
        if (basename(path).toLowerCase() === targetLower || lower === cleanLower || lower.endsWith('/' + cleanLower)) {
          if (!matches.some(function (item) { return String(item.path || item.id) === path; })) matches.push(node);
        }
      });
      if (matches.length) {
        matches.sort(function (a, b) {
          return preferMatch(String(a.path || a.id), String(b.path || b.id), dir);
        });
        return nodeInfoFromNode(matches[0]);
      }
    }

    const notes = indexData ? indexData.notes : [];
    const noteMatches = [];
    function pushNote(note) {
      if (!note || !note.path) return;
      if (!noteMatches.some(function (item) { return String(item.path) === String(note.path); })) {
        noteMatches.push(note);
      }
    }
    notes.forEach(function (note) {
      if (!note || !note.path) return;
      const path = String(note.path);
      const pathLower = path.toLowerCase();
      const noteBase = basename(path).toLowerCase();
      const stem = noteBase.replace(/\.(md|markdown)$/i, '');
      if (!hasExt && (stem === targetLower || noteBase === targetLower)) pushNote(note);
      if (wantNoteExt && (noteBase === targetLower || pathLower.endsWith('/' + cleanLower))) pushNote(note);
      if (clean.indexOf('/') !== -1) {
        const suffix = cleanLower;
        const noExt = pathLower.replace(/\.(md|markdown)$/i, '');
        if (!hasExt && (noExt === suffix || noExt.endsWith('/' + suffix))) pushNote(note);
        if (hasExt && pathLower.endsWith('/' + suffix)) pushNote(note);
      }
    });
    if (noteMatches.length) {
      noteMatches.sort(function (a, b) {
        return preferMatch(String(a.path), String(b.path), dir);
      });
      const matched = noteMatches[0];
      return { path: String(matched.path), kind: 'note', title: String(matched.title || basename(matched.path)) };
    }

    const aliasMatches = [];
    notes.forEach(function (note) {
      if (!note || !note.path) return;
      const aliases = Array.isArray(note.aliases) ? note.aliases : [];
      if (aliases.some(function (alias) { return String(alias).toLowerCase() === cleanLower; })) {
        aliasMatches.push(note);
      }
    });
    if (aliasMatches.length) {
      aliasMatches.sort(function (a, b) {
        return preferMatch(String(a.path), String(b.path), dir);
      });
      const matched = aliasMatches[0];
      return { path: String(matched.path), kind: 'note', title: String(matched.title || basename(matched.path)) };
    }
    return null;
  }

  function findOutgoingEntry(note, target, heading, raw) {
    const out = note && Array.isArray(note.outgoing) ? note.outgoing : [];
    if (raw) {
      for (let i = 0; i < out.length; i += 1) {
        if (String(out[i].raw || '') === String(raw)) return out[i];
      }
    }
    const tLower = String(target || '').trim().toLowerCase();
    if (!tLower) return null;
    const hLower = String(heading || '').trim().toLowerCase();
    let fallback = null;
    for (let i = 0; i < out.length; i += 1) {
      const entry = out[i];
      const et = String(entry.target || '').trim().toLowerCase();
      if (et !== tLower) continue;
      if (!hLower || String(entry.heading || '').trim().toLowerCase() === hLower) return entry;
      if (!fallback) fallback = entry;
    }
    return fallback;
  }

  async function loadIndex() {
    if (indexPromise) return indexPromise;
    indexPromise = (async function () {
      try {
        const data = await api.request('GET', 'api/v1/notes/index');
        indexData = normalizeIndex(data);
        indexError = '';
        rebuildMaps();
        refreshCurrentNoteFromIndex();
        renderNoteList();
        if (currentPath) {
          renderNoteHeader();
          renderInfoPanels();
        } else {
          renderPlaceholder();
        }
        if (graphController) graphController.setData(indexData);
        return indexData;
      } catch (err) {
        indexError = api.errorText(err);
        api.notify('加载笔记索引失败：' + indexError, true);
        renderNoteList();
        return null;
      } finally {
        indexPromise = null;
      }
    })();
    return indexPromise;
  }

  function refreshCurrentNoteFromIndex() {
    if (!currentPath) return;
    const note = findNoteByPath(currentPath);
    if (note) currentNote = note;
  }

  /* ---------- Notes list ---------- */

  function matchesListQuery(note, query) {
    if (!query) return true;
    const hay = [
      String(note.title || ''),
      String(note.path || ''),
      (Array.isArray(note.aliases) ? note.aliases.join(' ') : ''),
      (Array.isArray(note.tags) ? note.tags.map(function (tag) { return '#' + tag; }).join(' ') : ''),
    ].join(' ').toLowerCase();
    return query.split(/\s+/).every(function (part) {
      return !part || hay.indexOf(part) !== -1;
    });
  }

  function renderNoteList() {
    const listEl = $('notes-list');
    const emptyEl = $('notes-list-empty');
    if (!listEl) return;
    listEl.textContent = '';
    if (!indexData) {
      if (emptyEl) {
        emptyEl.textContent = indexError ? ('加载失败：' + indexError) : '暂无笔记数据';
        emptyEl.classList.remove('hidden');
      }
      return;
    }
    const notes = indexData.notes.slice().sort(compareNotesForList);
    const query = listQuery.trim().toLowerCase();
    const filtered = notes.filter(function (note) {
      return matchesListQuery(note, query);
    });
    if (!filtered.length) {
      if (emptyEl) {
        emptyEl.textContent = notes.length ? '没有匹配的笔记' : '还没有笔记，点击“新建笔记”开始';
        emptyEl.classList.remove('hidden');
      }
      return;
    }
    if (emptyEl) emptyEl.classList.add('hidden');
    filtered.forEach(function (note) {
      const path = String(note.path || '');
      const li = document.createElement('li');
      li.className = 'notes-list-item';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'notes-list-btn' + (path === currentPath ? ' active' : '');
      btn.title = path;
      const title = el('span', 'notes-list-title', note.title || basename(path));
      const pathEl = el('span', 'notes-list-path muted small', path);
      btn.appendChild(title);
      btn.appendChild(pathEl);
      const metaBits = [];
      if (Array.isArray(note.backlinks) && note.backlinks.length) {
        metaBits.push('反链 ' + note.backlinks.length);
      }
      if (Array.isArray(note.unresolved) && note.unresolved.length) {
        metaBits.push('未解析 ' + note.unresolved.length);
      }
      if (metaBits.length) {
        btn.appendChild(el('span', 'notes-list-meta muted small', metaBits.join(' · ')));
      }
      btn.addEventListener('click', function () {
        openNote(path);
      });
      li.appendChild(btn);
      listEl.appendChild(li);
    });
  }

  /* ---------- Resolution and navigation ---------- */

  function parseWikiInner(inner) {
    let body = String(inner == null ? '' : inner);
    let alias = '';
    const pipe = body.indexOf('|');
    if (pipe !== -1) {
      alias = body.slice(pipe + 1).trim();
      body = body.slice(0, pipe);
    }
    let target = body.trim();
    let heading = '';
    const hash = body.indexOf('#');
    if (hash !== -1) {
      target = body.slice(0, hash).trim();
      heading = body.slice(hash + 1).trim();
    }
    return { target: target, heading: heading, alias: alias };
  }

  function parseLocalLink(raw) {
    let value = String(raw == null ? '' : raw).trim().replace(/^<|>$/g, '');
    if (!value) return null;
    let heading = '';
    const hashIdx = value.indexOf('#');
    if (hashIdx !== -1) {
      heading = safeDecode(value.slice(hashIdx + 1));
      value = value.slice(0, hashIdx);
    }
    const qIdx = value.indexOf('?');
    if (qIdx !== -1) value = value.slice(0, qIdx);
    value = safeDecode(value).trim();
    return { path: value, heading: heading };
  }

  function parseLinkDest(inner) {
    let text = String(inner == null ? '' : inner).trim();
    if (!text) return '';
    if (text.charAt(0) === '<') {
      const end = text.indexOf('>');
      if (end !== -1) return text.slice(1, end).trim();
    }
    const match = /^(\S+)(?:\s+["'].*["'])?$/.exec(text);
    return match ? match[1] : text;
  }

  function normalizeMarkdownLinkTarget(inner) {
    return parseLinkDest(inner);
  }

  function isSafeExternalUrl(url) {
    const text = String(url || '').trim();
    if (!text) return false;
    return /^(?:https?:\/\/|mailto:)/i.test(text);
  }

  function isExternalHttp(url) {
    return /^https?:\/\//i.test(String(url || '').trim());
  }

  function handleAttachmentOpen(path) {
    if (!path) return;
    const url = 'api/v1/files/download?path=' + encodeURIComponent(path);
    const link = document.createElement('a');
    link.href = url;
    link.download = basename(path) || 'download';
    link.style.display = 'none';
    document.body.appendChild(link);
    try {
      link.click();
    } catch (err) {
      void err;
    }
    if (link.parentNode) link.parentNode.removeChild(link);
    api.notify('附件：' + path + '（开始下载）');
  }

  function resolveAttachmentForImage(sourcePath, rawUrl) {
    const target = String(rawUrl || '').trim();
    if (!target) return '';
    if (isExternalHttp(target)) return '';
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return '';
    const parsed = parseLocalLink(target);
    if (!parsed || !parsed.path) return '';
    const info = resolveTargetPath(sourcePath, parsed.path);
    if (info) return info.path;
    const dir = dirname(sourcePath || '');
    if (target.charAt(0) === '/') return normalizeRelPath(target);
    if (dir) return normalizeRelPath(dir + '/' + parsed.path);
    return normalizeRelPath(parsed.path);
  }

  function scrollToHeading(heading) {
    const targetHeading = safeDecode(String(heading || '').trim());
    if (!targetHeading) return;
    if (targetHeading.charAt(0) === '^') return;
    const content = $('notes-content');
    if (!content) return;
    const slug = slugifyHeading(targetHeading);
    let target = currentAnchors.get(slug) || currentAnchors.get(targetHeading.toLowerCase());
    if (!target) {
      const headings = content.querySelectorAll('h1, h2, h3, h4, h5, h6');
      for (let i = 0; i < headings.length; i += 1) {
        const text = String(headings[i].textContent || '').trim();
        if (text.toLowerCase() === targetHeading.toLowerCase() || slugifyHeading(text) === slug) {
          target = headings[i];
          break;
        }
      }
    }
    if (target) {
      try {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (err) {
        target.scrollIntoView();
      }
      target.classList.add('heading-flash');
      setTimeout(function () {
        target.classList.remove('heading-flash');
      }, 1600);
    } else {
      api.notify('未找到标题：' + targetHeading, true);
    }
  }

  function handleWikiNavigate(sourcePath, info, embed, raw) {
    if (!info.target) {
      scrollToHeading(info.heading || '');
      return;
    }
    const note = findNoteByPath(sourcePath);
    let resolvedPath = '';
    let kind = '';
    const outgoing = findOutgoingEntry(note, info.target, info.heading, raw);
    if (outgoing && outgoing.resolved_path) {
      resolvedPath = String(outgoing.resolved_path);
      kind = String(outgoing.kind || '');
    }
    if (!resolvedPath) {
      const targetInfo = resolveTargetPath(sourcePath, info.target);
      if (targetInfo) {
        resolvedPath = targetInfo.path;
        kind = targetInfo.kind;
      }
    }
    if (resolvedPath) {
      const isAttachment = kind === 'attachment' || (!isNoteExtName(resolvedPath) && !isNoteExtName(info.target));
      if (isAttachment) {
        handleAttachmentOpen(resolvedPath);
      } else {
        openNote(resolvedPath, info.heading || '');
      }
      return;
    }
    const looksAttachment = /\.[A-Za-z0-9]+$/.test(info.target) && !isNoteExtName(info.target);
    if (looksAttachment) {
      api.notify('未找到附件：' + info.target, true);
      return;
    }
    handleUnresolvedClick(sourcePath, {
      target: info.target,
      heading: info.heading || '',
      alias: info.alias || '',
      embed: !!embed,
      raw: raw || ('[[' + info.target + ']]'),
    });
  }

  function handleLocalLinkNavigate(sourcePath, parsed, rawDest) {
    if (!parsed) return;
    if (!parsed.path) {
      scrollToHeading(parsed.heading || '');
      return;
    }
    const note = findNoteByPath(sourcePath);
    let resolvedPath = '';
    let kind = '';
    const outgoing = findOutgoingEntry(note, parsed.path, parsed.heading, rawDest);
    if (outgoing && outgoing.resolved_path) {
      resolvedPath = String(outgoing.resolved_path);
      kind = String(outgoing.kind || '');
    }
    if (!resolvedPath) {
      const targetInfo = resolveTargetPath(sourcePath, parsed.path);
      if (targetInfo) {
        resolvedPath = targetInfo.path;
        kind = targetInfo.kind;
      }
    }
    if (resolvedPath) {
      const isAttachment = kind === 'attachment' || (!isNoteExtName(resolvedPath) && !isNoteExtName(parsed.path));
      if (isAttachment) handleAttachmentOpen(resolvedPath);
      else openNote(resolvedPath, parsed.heading || '');
      return;
    }
    const hasExt = /\.[A-Za-z0-9]+$/.test(basename(parsed.path));
    if (hasExt && !isNoteExtName(parsed.path)) {
      api.notify('未找到附件：' + parsed.path, true);
      return;
    }
    handleUnresolvedClick(sourcePath, {
      target: parsed.path,
      heading: parsed.heading || '',
      alias: '',
      embed: false,
      raw: rawDest,
    });
  }

  /* ---------- Markdown rendering (DOM-only, all text via textContent) ---------- */

  function appendInline(parent, text, sourcePath, depth) {
    const level = depth || 0;
    if (level > 8) {
      parent.appendChild(document.createTextNode(String(text || '')));
      return;
    }
    const src = String(text == null ? '' : text);
    let i = 0;
    let buf = '';
    const flush = function () {
      if (buf) {
        parent.appendChild(document.createTextNode(buf));
        buf = '';
      }
    };
    while (i < src.length) {
      const ch = src.charAt(i);
      if (ch === '\\' && i + 1 < src.length && '\\`*_{}[]()#+-.!|~'.indexOf(src.charAt(i + 1)) !== -1) {
        buf += src.charAt(i + 1);
        i += 2;
        continue;
      }
      if (ch === '`') {
        let ticks = 0;
        while (src.charAt(i + ticks) === '`') ticks += 1;
        const marker = src.slice(i, i + ticks);
        const end = src.indexOf(marker, i + ticks);
        if (end !== -1) {
          flush();
          const code = document.createElement('code');
          code.className = 'inline-code';
          code.textContent = src.slice(i + ticks, end);
          parent.appendChild(code);
          i = end + ticks;
          continue;
        }
      }
      if (ch === '!' && src.slice(i, i + 3) === '![[') {
        const end = src.indexOf(']]', i + 3);
        if (end !== -1) {
          flush();
          const inner = src.slice(i + 3, end);
          appendWikilink(parent, inner, true, sourcePath);
          i = end + 2;
          continue;
        }
      }
      if (ch === '[' && src.slice(i, i + 2) === '[[') {
        const end = src.indexOf(']]', i + 2);
        if (end !== -1) {
          flush();
          const inner = src.slice(i + 2, end);
          appendWikilink(parent, inner, false, sourcePath);
          i = end + 2;
          continue;
        }
      }
      if (ch === '!' && src.charAt(i + 1) === '[') {
        const rest = src.slice(i);
        const match = /^!\[([^\]]*)\]\(([^)]+)\)/.exec(rest);
        if (match) {
          flush();
          appendMarkdownImage(parent, match[1], match[2], sourcePath);
          i += match[0].length;
          continue;
        }
      }
      if (ch === '[' && src.charAt(i + 1) !== '[') {
        const rest = src.slice(i);
        const match = /^\[([^\]]+)\]\(([^)]+)\)/.exec(rest);
        if (match) {
          flush();
          appendMarkdownLink(parent, match[1], match[2], sourcePath);
          i += match[0].length;
          continue;
        }
      }
      if (src.slice(i, i + 2) === '**' || src.slice(i, i + 2) === '__') {
        const marker = src.slice(i, i + 2);
        const end = src.indexOf(marker, i + 2);
        if (end !== -1 && end > i + 2) {
          flush();
          const strong = document.createElement('strong');
          appendInline(strong, src.slice(i + 2, end), sourcePath, level + 1);
          parent.appendChild(strong);
          i = end + 2;
          continue;
        }
      }
      if (src.slice(i, i + 2) === '~~') {
        const end = src.indexOf('~~', i + 2);
        if (end !== -1 && end > i + 2) {
          flush();
          const del = document.createElement('del');
          appendInline(del, src.slice(i + 2, end), sourcePath, level + 1);
          parent.appendChild(del);
          i = end + 2;
          continue;
        }
      }
      if (ch === '*' || ch === '_') {
        const prev = i > 0 ? src.charAt(i - 1) : '';
        const next = src.charAt(i + 1);
        const wordish = /[A-Za-z0-9\u3400-\u9fff]/.test(prev) || /[A-Za-z0-9\u3400-\u9fff]/.test(next);
        const allow = ch === '*' || !wordish;
        let end = allow ? src.indexOf(ch, i + 1) : -1;
        if (end !== -1 && ch === '_') {
          const after = src.charAt(end + 1);
          if (/[A-Za-z0-9\u3400-\u9fff]/.test(after)) end = -1;
        }
        if (end > i + 1 && !/\s/.test(src.charAt(i + 1))) {
          flush();
          const em = document.createElement('em');
          appendInline(em, src.slice(i + 1, end), sourcePath, level + 1);
          parent.appendChild(em);
          i = end + 1;
          continue;
        }
      }
      if (ch === '\n') {
        flush();
        parent.appendChild(document.createElement('br'));
        i += 1;
        continue;
      }
      buf += ch;
      i += 1;
    }
    flush();
  }

  function appendWikilink(parent, inner, embed, sourcePath) {
    const info = parseWikiInner(inner);
    const displayTarget = (info.target || '') + (info.heading ? '#' + info.heading : '');
    const label = info.alias || displayTarget || info.heading || '链接';
    const raw = embed ? ('![[' + inner + ']]') : ('[[' + inner + ']]');

    if (embed && info.target) {
      const targetInfo = resolveTargetPath(sourcePath, info.target);
      if (targetInfo && targetInfo.kind === 'attachment' && isImagePath(targetInfo.path)) {
        appendAttachmentFigure(parent, targetInfo.path, info.alias || basename(targetInfo.path));
        return;
      }
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wikilink' + (embed ? ' wikilink-embed' : '');
    btn.textContent = embed ? ('嵌入 ' + label) : label;
    btn.title = raw;
    const note = findNoteByPath(sourcePath);
    const outgoing = findOutgoingEntry(note, info.target, info.heading, raw);
    let resolved = outgoing && outgoing.resolved_path ? true : false;
    if (!resolved && info.target) {
      resolved = !!resolveTargetPath(sourcePath, info.target);
    }
    if (!resolved && info.target) btn.classList.add('wikilink-unresolved');
    btn.addEventListener('click', function (ev) {
      ev.preventDefault();
      handleWikiNavigate(sourcePath, info, embed, raw);
    });
    parent.appendChild(btn);
  }

  function appendAttachmentFigure(parent, path, alt) {
    const fig = document.createElement('figure');
    fig.className = 'md-image';
    const img = document.createElement('img');
    img.src = 'api/v1/files/download?path=' + encodeURIComponent(path);
    img.alt = alt || basename(path);
    img.loading = 'lazy';
    img.className = 'md-image-img';
    img.addEventListener('click', function (ev) {
      ev.preventDefault();
      handleAttachmentOpen(path);
    });
    fig.appendChild(img);
    const cap = document.createElement('figcaption');
    cap.appendChild(button('md-image-caption', (alt || basename(path)) + '（点击下载）', function () {
      handleAttachmentOpen(path);
    }));
    fig.appendChild(cap);
    parent.appendChild(fig);
  }

  function appendExternalImage(parent, url, alt) {
    const fig = document.createElement('figure');
    fig.className = 'md-image';
    const img = document.createElement('img');
    img.src = url;
    img.alt = alt || '';
    img.loading = 'lazy';
    img.className = 'md-image-img';
    fig.appendChild(img);
    const cap = document.createElement('figcaption');
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.className = 'md-link';
    a.textContent = alt || url;
    cap.appendChild(a);
    fig.appendChild(cap);
    parent.appendChild(fig);
  }

  function appendMarkdownImage(parent, alt, destInner, sourcePath) {
    const dest = normalizeMarkdownLinkTarget(destInner);
    if (!dest) {
      parent.appendChild(document.createTextNode(alt || ''));
      return;
    }
    if (isExternalHttp(dest)) {
      appendExternalImage(parent, dest, alt);
      return;
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dest)) {
      parent.appendChild(document.createTextNode(alt || dest));
      return;
    }
    const localPath = resolveAttachmentForImage(sourcePath, dest);
    if (localPath) {
      appendAttachmentFigure(parent, localPath, alt || basename(localPath));
    } else {
      parent.appendChild(document.createTextNode(alt || dest));
    }
  }

  function appendMarkdownLink(parent, labelText, destInner, sourcePath) {
    const dest = normalizeMarkdownLinkTarget(destInner);
    if (!dest) {
      appendInline(parent, labelText, sourcePath, 1);
      return;
    }
    if (isSafeExternalUrl(dest)) {
      const a = document.createElement('a');
      a.href = dest;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.className = 'md-link';
      appendInline(a, labelText || dest, sourcePath, 1);
      parent.appendChild(a);
      return;
    }
    if (dest.charAt(0) === '#') {
      const btn = button('md-link wikilink', labelText || dest, function () {
        scrollToHeading(dest.slice(1));
      });
      parent.appendChild(btn);
      return;
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dest)) {
      parent.appendChild(document.createTextNode(labelText || dest));
      return;
    }
    const parsed = parseLocalLink(dest);
    const btn = button('md-link', labelText || dest, function () {
      handleLocalLinkNavigate(sourcePath, parsed, dest);
    });
    parent.appendChild(btn);
  }

  function isBlockStartLine(line) {
    if (/^\s*$/.test(line)) return true;
    if (/^\s*(`{3,}|~{3,})/.test(line)) return true;
    if (/^(#{1,6})\s+/.test(line)) return true;
    if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) return true;
    if (/^\s*>/.test(line)) return true;
    if (/^\s*(?:[-+*]|\d+[.)])\s+/.test(line)) return true;
    return false;
  }

  function parseListBlock(lines, start, sourcePath) {
    const first = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/.exec(lines[start]);
    const baseIndent = first[1].length;
    const ordered = /\d/.test(first[2]);
    const list = document.createElement(ordered ? 'ol' : 'ul');
    let i = start;
    while (i < lines.length) {
      const match = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/.exec(lines[i]);
      if (!match) break;
      const indent = match[1].length;
      if (indent < baseIndent) break;
      if (indent > baseIndent) {
        const lastLi = list.lastElementChild;
        if (lastLi) {
          const nested = parseListBlock(lines, i, sourcePath);
          lastLi.appendChild(nested.el);
          i = nested.next;
          continue;
        }
        break;
      }
      const isOrdered = /\d/.test(match[2]);
      if (isOrdered !== ordered) break;
      const li = document.createElement('li');
      appendInline(li, match[3], sourcePath, 0);
      list.appendChild(li);
      i += 1;
    }
    return { el: list, next: i };
  }

  function renderMarkdown(source, sourcePath) {
    const root = document.createElement('div');
    root.className = 'markdown-body';
    const anchors = new Map();
    const slugCounts = new Map();
    const lines = stripFrontmatter(source).split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*$/.test(line)) {
        i += 1;
        continue;
      }
      const fence = /^\s*(`{3,}|~{3,})\s*([\w+.#-]*)\s*$/.exec(line);
      if (fence) {
        const markerChar = fence[1].charAt(0);
        const markerLen = fence[1].length;
        const lang = fence[2] || '';
        const closing = new RegExp('^\\s*' + (markerChar === '`' ? '`' : '~') + '{' + markerLen + ',}\\s*$');
        const codeLines = [];
        i += 1;
        while (i < lines.length && !closing.test(lines[i])) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        if (lang) code.className = 'language-' + lang;
        code.textContent = codeLines.join('\n');
        pre.appendChild(code);
        root.appendChild(pre);
        continue;
      }
      const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) {
        const level = heading[1].length;
        const h = document.createElement('h' + level);
        const rawHeading = heading[2].trim();
        const plain = rawHeading.replace(/[`*_~]/g, '');
        const base = slugifyHeading(plain);
        const count = slugCounts.get(base) || 0;
        slugCounts.set(base, count + 1);
        const slug = count ? base + '-' + (count + 1) : base;
        h.id = 'h-' + slug;
        appendInline(h, rawHeading, sourcePath, 0);
        anchors.set(slug, h);
        root.appendChild(h);
        i += 1;
        continue;
      }
      if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) {
        root.appendChild(document.createElement('hr'));
        i += 1;
        continue;
      }
      if (/^\s*>/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        const bq = document.createElement('blockquote');
        appendInline(bq, quoteLines.join('\n'), sourcePath, 0);
        root.appendChild(bq);
        continue;
      }
      if (/^\s*(?:[-+*]|\d+[.)])\s+/.test(line)) {
        const parsed = parseListBlock(lines, i, sourcePath);
        root.appendChild(parsed.el);
        i = parsed.next;
        continue;
      }
      const paraLines = [];
      while (i < lines.length && !isBlockStartLine(lines[i])) {
        paraLines.push(lines[i]);
        i += 1;
      }
      if (paraLines.length) {
        const p = document.createElement('p');
        appendInline(p, paraLines.join('\n'), sourcePath, 0);
        root.appendChild(p);
      } else {
        i += 1;
      }
    }
    return { root: root, anchors: anchors };
  }

  /* ---------- Note view ---------- */

  function renderNoteHeader() {
    const titleEl = $('notes-title');
    const metaEl = $('notes-meta');
    if (!titleEl || !metaEl) return;
    if (!currentPath) {
      titleEl.textContent = '选择或新建一篇笔记';
      metaEl.textContent = '';
      return;
    }
    titleEl.textContent = (currentNote && currentNote.title) ? String(currentNote.title) : basename(currentPath);
    const bits = [currentPath];
    if (currentVersionId) bits.push('版本 ' + shortVersion(currentVersionId));
    const size = currentMeta && currentMeta.size !== undefined ? currentMeta.size : (currentNote ? currentNote.size : null);
    if (size !== undefined && size !== null) bits.push(api.formatBytes(size));
    const updated = (currentMeta && currentMeta.updated_at) || (currentNote && currentNote.updated_at) || '';
    if (updated) bits.push('更新 ' + api.formatTime(updated));
    metaEl.textContent = bits.join(' · ');
  }

  function renderPlaceholder() {
    currentAnchors = new Map();
    const content = $('notes-content');
    if (content) {
      content.textContent = '';
      content.classList.remove('hidden');
      let text = '加载笔记索引后即可开始。';
      if (indexData) {
        text = indexData.notes.length ? '从左侧选择一篇笔记，或点击“新建笔记”开始。' : '还没有笔记，点击“新建笔记”创建第一篇笔记。';
      } else if (indexError) {
        text = '加载失败：' + indexError;
      }
      content.appendChild(el('div', 'notes-placeholder', text));
    }
    const titleEl = $('notes-title');
    if (titleEl) titleEl.textContent = '选择或新建一篇笔记';
    const metaEl = $('notes-meta');
    if (metaEl) metaEl.textContent = '';
    renderInfoPanels();
    updateToolbar();
  }

  function renderCurrentNote(heading) {
    const content = $('notes-content');
    if (!content) return;
    content.textContent = '';
    content.classList.remove('hidden');
    if (!currentPath) {
      renderPlaceholder();
      return;
    }
    if (!currentContent || !currentContent.trim()) {
      currentAnchors = new Map();
      content.appendChild(el('div', 'notes-placeholder', '这篇笔记是空的，点击“编辑”开始书写。'));
    } else {
      const rendered = renderMarkdown(currentContent, currentPath);
      currentAnchors = rendered.anchors;
      content.appendChild(rendered.root);
    }
    renderNoteHeader();
    renderInfoPanels();
    updateToolbar();
    if (heading) scrollToHeading(heading);
  }

  function appendPanelLinks(container, items, emptyText) {
    if (!container) return;
    container.textContent = '';
    if (!items.length) {
      container.appendChild(el('p', 'muted small', emptyText));
      return;
    }
    items.forEach(function (item) {
      container.appendChild(item);
    });
  }

  function renderInfoPanels() {
    const tagsEl = $('notes-tags');
    const backlinksEl = $('notes-backlinks');
    const outgoingEl = $('notes-outgoing');
    const sourceEl = $('notes-source');

    if (tagsEl) {
      tagsEl.textContent = '';
      const tags = currentNote && Array.isArray(currentNote.tags) ? currentNote.tags : [];
      if (!currentPath) {
        tagsEl.appendChild(el('span', 'muted small', '未选择笔记'));
      } else if (!tags.length) {
        tagsEl.appendChild(el('span', 'muted small', '无标签'));
      } else {
        tags.forEach(function (tag) {
          tagsEl.appendChild(el('span', 'tag-chip', '#' + String(tag)));
        });
      }
    }

    if (backlinksEl) {
      backlinksEl.textContent = '';
      const backlinks = currentNote && Array.isArray(currentNote.backlinks) ? currentNote.backlinks : [];
      if (!currentPath) {
        backlinksEl.appendChild(el('p', 'muted small', '未选择笔记'));
      } else if (!backlinks.length) {
        backlinksEl.appendChild(el('p', 'muted small', '暂无反向链接'));
      } else {
        backlinks.forEach(function (item) {
          const from = String(item.from || '');
          if (!from) return;
          const label = (item.from_title ? String(item.from_title) : from) +
            (item.alias ? '（别名：' + item.alias + '）' : '') +
            (item.heading ? ' #' + item.heading : '') +
            (item.embed ? ' · 嵌入' : '');
          const btn = button('notes-link-btn', '← ' + label, function () {
            openNote(from, item.heading || '');
          });
          btn.title = from;
          backlinksEl.appendChild(btn);
        });
      }
    }

    if (outgoingEl) {
      outgoingEl.textContent = '';
      const outgoing = currentNote && Array.isArray(currentNote.outgoing) ? currentNote.outgoing : [];
      const extraUnresolved = currentNote && Array.isArray(currentNote.unresolved) ? currentNote.unresolved : [];
      const seen = new Set();
      const entries = [];
      outgoing.forEach(function (entry) {
        const key = [entry.target || '', entry.raw || '', entry.heading || '', entry.block || '', entry.alias || '', entry.embed ? '1' : '0'].join('\u0000');
        seen.add(key);
        entries.push(entry);
      });
      extraUnresolved.forEach(function (entry) {
        const key = [entry.target || '', entry.raw || '', entry.heading || '', entry.block || '', entry.alias || '', entry.embed ? '1' : '0'].join('\u0000');
        if (seen.has(key)) return;
        seen.add(key);
        entries.push(entry);
      });
      if (!currentPath) {
        outgoingEl.appendChild(el('p', 'muted small', '未选择笔记'));
      } else if (!entries.length) {
        outgoingEl.appendChild(el('p', 'muted small', '暂无出链'));
      } else {
        entries.forEach(function (entry) {
          const labelBase = entry.alias || entry.target || entry.raw || '';
          const suffix = entry.heading ? '#' + entry.heading : '';
          const embedPrefix = entry.embed ? '嵌入 ' : '';
          if (entry.resolved_path) {
            const resolvedPath = String(entry.resolved_path);
            const isAttachment = entry.kind === 'attachment' || (!isNoteExtName(resolvedPath) && !isNoteExtName(entry.target || ''));
            const text = (isAttachment ? '附件 ' : '→ ') + embedPrefix + labelBase + suffix;
            const btn = button('notes-link-btn', text, function () {
              if (isAttachment) handleAttachmentOpen(resolvedPath);
              else openNote(resolvedPath, entry.heading || '');
            });
            btn.title = resolvedPath;
            outgoingEl.appendChild(btn);
          } else {
            const text = '未解析 ' + embedPrefix + labelBase + suffix;
            const btn = button('notes-link-btn unresolved', text, function () {
              handleUnresolvedClick(currentPath, entry);
            });
            btn.title = entry.raw || labelBase;
            outgoingEl.appendChild(btn);
          }
        });
      }
    }

    if (sourceEl) {
      sourceEl.textContent = '';
      if (!currentPath) {
        sourceEl.appendChild(el('p', 'muted small', '未选择笔记'));
      } else {
        const lines = [];
        lines.push('路径：' + currentPath);
        lines.push('版本：' + (currentVersionId ? shortVersion(currentVersionId) : '未知'));
        if (currentMeta && currentMeta.current_version_id && currentVersionId && String(currentMeta.current_version_id) !== String(currentVersionId)) {
          lines.push('服务器最新版本：' + shortVersion(currentMeta.current_version_id) + '（保存冲突时不覆盖，请重新打开笔记）');
        }
        const size = currentMeta && currentMeta.size !== undefined ? currentMeta.size : (currentNote ? currentNote.size : null);
        if (size !== undefined && size !== null) lines.push('大小：' + api.formatBytes(size));
        const updated = (currentMeta && currentMeta.updated_at) || (currentNote && currentNote.updated_at) || '';
        if (updated) lines.push('更新时间：' + api.formatTime(updated));
        if (currentMeta && currentMeta.sha256) lines.push('SHA256：' + String(currentMeta.sha256).slice(0, 12) + '…');
        if (currentNote && Array.isArray(currentNote.aliases) && currentNote.aliases.length) {
          lines.push('别名：' + currentNote.aliases.join('、'));
        }
        lines.forEach(function (line) {
          sourceEl.appendChild(el('div', 'notes-source-line', line));
        });
      }
    }
  }

  async function openNote(path, heading, opts) {
    const options = opts || {};
    const rawPath = String(path || '');
    if (!rawPath) return;
    if (!indexData) {
      await loadIndex();
      if (!indexData) return;
    }
    let note = findNoteByPath(rawPath);
    if (!note && findNoteForTarget(rawPath)) note = findNoteForTarget(rawPath);
    if (!note) {
      await loadIndex();
      note = findNoteByPath(rawPath) || findNoteForTarget(rawPath);
    }
    if (!note) {
      api.notify('笔记不存在：' + rawPath, true);
      return;
    }
    if (editMode && editDirty && currentPath && currentPath !== note.path) {
      if (!window.confirm('当前笔记有未保存修改，确定放弃并切换吗？')) return;
    }
    const seq = ++openSeq;
    const targetPath = String(note.path);
    currentPath = targetPath;
    currentNote = note;
    currentContent = '';
    currentVersionId = String(note.version_id || '');
    currentMeta = null;
    editMode = false;
    editDirty = false;
    noteLoading = true;
    setNotesStatus('正在加载笔记…', false);
    renderNoteList();
    renderNoteHeader();
    updateToolbar();
    const contentEl = $('notes-content');
    const editorEl = $('notes-editor');
    if (editorEl) {
      editorEl.classList.add('hidden');
      editorEl.value = '';
    }
    if (contentEl) {
      contentEl.textContent = '';
      contentEl.classList.remove('hidden');
      contentEl.appendChild(el('p', 'muted', '加载中…'));
    }
    renderInfoPanels();
    try {
      const encoded = encodeURIComponent(targetPath);
      const results = await Promise.allSettled([
        api.request('GET', 'api/v1/files/meta?path=' + encoded),
        api.rawFetch('GET', 'api/v1/files/download?path=' + encoded),
      ]);
      if (seq !== openSeq) return;
      const metaResult = results[0];
      const dlResult = results[1];
      if (dlResult.status !== 'fulfilled') throw dlResult.reason;
      const res = dlResult.value;
      if (!res || !res.ok) {
        let detail = '';
        try {
          const text = await res.text();
          const parsed = JSON.parse(text);
          detail = parsed && (parsed.message || parsed.error) ? String(parsed.message || parsed.error) : '';
        } catch (err) {
          detail = '';
        }
        const httpErr = new Error(detail || ('HTTP ' + (res ? res.status : 'error')));
        httpErr.status = res ? res.status : 0;
        throw httpErr;
      }
      const text = await res.text();
      if (seq !== openSeq) return;
      currentContent = text;
      if (metaResult.status === 'fulfilled') {
        const metaData = metaResult.value;
        currentMeta = metaData && metaData.entry ? metaData.entry : null;
      }
      const headerVersion = res.headers && res.headers.get ? res.headers.get('X-OpenDocs-Version') : '';
      if (headerVersion) currentVersionId = String(headerVersion);
      if (currentMeta && currentMeta.current_version_id) currentVersionId = String(currentMeta.current_version_id);
      if (!currentVersionId && note.version_id) currentVersionId = String(note.version_id);
      noteLoading = false;
      editMode = false;
      editDirty = false;
      setNotesStatus(currentVersionId ? ('当前版本 ' + shortVersion(currentVersionId)) : '', false);
      renderCurrentNote(heading || '');
      if (editorEl) editorEl.value = currentContent;
      if (options.startEdit && !currentContent.trim()) {
        enterEditMode();
      }
    } catch (err) {
      if (seq !== openSeq) return;
      noteLoading = false;
      const message = err && err.message ? String(err.message) : api.errorText(err);
      setNotesStatus('打开笔记失败：' + message, true);
      api.notify('打开笔记失败：' + message, true);
      if (contentEl) {
        contentEl.textContent = '';
        contentEl.classList.remove('hidden');
        const errEl = el('p', 'error', '打开笔记失败：' + message);
        contentEl.appendChild(errEl);
      }
      updateToolbar();
    }
  }

  function setEditMode(editing) {
    editMode = !!editing && !!currentPath;
    const editorEl = $('notes-editor');
    const contentEl = $('notes-content');
    if (editorEl) editorEl.classList.toggle('hidden', !editMode);
    if (contentEl) contentEl.classList.toggle('hidden', editMode);
    updateToolbar();
  }

  function enterEditMode() {
    if (!currentPath || noteLoading || saveBusy || editMode) return;
    const editorEl = $('notes-editor');
    if (editorEl) editorEl.value = currentContent;
    editDirty = false;
    setEditMode(true);
    setNotesStatus('编辑中 · 基线版本 ' + shortVersion(currentVersionId), false);
    if (editorEl) {
      try {
        editorEl.focus();
      } catch (err) {
        void err;
      }
    }
  }

  function leaveEditMode() {
    if (!editMode) return;
    if (saveBusy) return;
    if (editDirty && !window.confirm('放弃未保存的修改并返回预览？')) return;
    editDirty = false;
    const editorEl = $('notes-editor');
    if (editorEl) editorEl.value = currentContent;
    setEditMode(false);
    renderCurrentNote('');
  }

  function cancelEdit() {
    if (!editMode || saveBusy) return;
    if (editDirty && !window.confirm('放弃未保存的修改？')) return;
    editDirty = false;
    const editorEl = $('notes-editor');
    if (editorEl) editorEl.value = currentContent;
    setEditMode(false);
    renderCurrentNote('');
    setNotesStatus('已取消编辑', false);
  }

  async function refreshMetaOnly(path, opts) {
    const options = opts || {};
    try {
      const data = await api.request('GET', 'api/v1/files/meta?path=' + encodeURIComponent(path));
      const entry = data && data.entry ? data.entry : null;
      if (entry && path === currentPath) {
        currentMeta = entry;
        if (options.updateBase !== false && entry.current_version_id) {
          currentVersionId = String(entry.current_version_id);
        }
        if (currentNote) {
          currentNote = Object.assign({}, currentNote, {
            updated_at: entry.updated_at || currentNote.updated_at,
            size: entry.size !== undefined ? entry.size : currentNote.size,
          });
        }
        renderNoteHeader();
        renderInfoPanels();
      }
      return entry;
    } catch (err) {
      return null;
    }
  }

  async function saveCurrentNote() {
    if (!currentPath || !editMode || saveBusy) return;
    const path = currentPath;
    const editorEl = $('notes-editor');
    const content = editorEl ? editorEl.value : currentContent;
    saveBusy = true;
    updateToolbar();
    setNotesStatus('正在保存…', false);
    try {
      if (!currentVersionId) {
        await refreshMetaOnly(path, { updateBase: true });
      }
      const headers = { 'Content-Type': 'text/plain; charset=utf-8' };
      if (currentVersionId) headers['X-OpenDocs-Base-Version'] = currentVersionId;
      const data = await api.request('PUT', 'api/v1/files/upload?path=' + encodeURIComponent(path), {
        body: content,
        headers: headers,
      });
      await refreshMetaOnly(path);
      const fileObj = data && data.file ? data.file : null;
      const verObj = data && data.version ? data.version : null;
      if (verObj && verObj.id) currentVersionId = String(verObj.id);
      else if (fileObj && fileObj.current_version_id) currentVersionId = String(fileObj.current_version_id);
      else if (currentMeta && currentMeta.current_version_id) currentVersionId = String(currentMeta.current_version_id);
      if (fileObj) currentMeta = Object.assign({}, currentMeta || {}, fileObj);
      currentContent = content;
      editDirty = false;
      setEditMode(false);
      renderCurrentNote('');
      const unchanged = !!(data && data.status === 'unchanged');
      setNotesStatus(unchanged ? '内容未变化' : ('已保存 · 版本 ' + shortVersion(currentVersionId)), false);
      api.notify(unchanged ? '笔记内容未变化' : ('已保存笔记：' + path));
      await Promise.allSettled([
        loadIndex(),
        refreshMetaOnly(path),
        api.loadFiles(api.state ? api.state.cwd : ''),
      ]);
    } catch (err) {
      if (err && err.status === 409) {
        const conflictPath = err.data && err.data.conflict_path ? String(err.data.conflict_path) : '';
        const latest = err.data && err.data.current_version_id ? String(err.data.current_version_id) : '';
        let message = '保存冲突：笔记已被其他设备修改，未覆盖原文件';
        if (conflictPath) message += '；你的内容已存为冲突副本：' + conflictPath;
        if (latest) message += '（服务器最新版本 ' + shortVersion(latest) + '）';
        setNotesStatus(message, true);
        api.notify(message, true);
        await refreshMetaOnly(path, { updateBase: false });
        await Promise.allSettled([loadIndex(), refreshMetaOnly(path, { updateBase: false })]);
        updateToolbar();
      } else {
        const message = '保存失败：' + api.errorText(err);
        setNotesStatus(message, true);
        api.notify(message, true);
        updateToolbar();
      }
    } finally {
      saveBusy = false;
      updateToolbar();
    }
  }

  /* ---------- Create notes / unresolved links ---------- */

  function validateNewNotePath(raw) {
    let name = String(raw == null ? '' : raw).trim();
    if (!name) return { error: '名称不能为空' };
    if (name.indexOf('\\') !== -1) return { error: '路径不能包含反斜杠' };
    name = name.replace(/^\/+/, '');
    const parts = name.split('/');
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part) return { error: '路径不能包含空段' };
      if (part === '.' || part === '..') return { error: '名称不合法' };
      if (/[\u0000-\u001f\u007f]/.test(part)) return { error: '名称包含非法字符' };
      if (part.charAt(0) === '.') return { error: '名称不能以 . 开头' };
      if (/[ .]$/.test(part)) return { error: '名称不能以空格或点结尾' };
    }
    if (!isNoteExtName(name)) name += '.md';
    return { path: name };
  }

  function resolveCreatePath(sourcePath, target) {
    let clean = String(target || '').trim().replace(/^<|>$/g, '').replace(/\\/g, '/');
    if (!clean) return '';
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) return '';
    clean = clean.replace(/^\/+/, '').replace(/^\.\/+/, '');
    let full;
    if (clean.indexOf('/') === -1) {
      full = clean;
    } else {
      const dir = dirname(sourcePath || '');
      full = dir ? dir + '/' + clean : clean;
    }
    const normalized = normalizeRelPath(full);
    if (!normalized) return '';
    if (!isNoteExtName(normalized)) return normalized + '.md';
    return normalized;
  }

  function openNewNoteDialog() {
    const dlg = $('dlg-new-note');
    const nameInput = $('new-note-name');
    const errEl = $('new-note-error');
    if (!dlg) return;
    if (nameInput) nameInput.value = '';
    if (errEl) errEl.textContent = '';
    if (!dlg.open) dlg.showModal();
    setTimeout(function () {
      try {
        if (nameInput) nameInput.focus();
      } catch (err) {
        void err;
      }
    }, 0);
  }

  function closeNewNoteDialog() {
    const dlg = $('dlg-new-note');
    if (dlg && dlg.open) {
      try {
        dlg.close();
      } catch (err) {
        void err;
      }
    }
  }

  async function createNoteAtPath(path, initialContent, heading, opts) {
    const options = opts || {};
    const content = initialContent == null ? '' : String(initialContent);
    const data = await api.request('PUT', 'api/v1/files/upload?path=' + encodeURIComponent(path), {
      body: content,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
    if (data && data.status === 'conflict') {
      const conflictErr = new Error('目标已存在同名文件');
      conflictErr.status = 409;
      throw conflictErr;
    }
    api.notify('已创建笔记：' + path);
    await loadIndex();
    if (activeView !== 'notes' && api.switchView) api.switchView('notes');
    await openNote(path, heading || '', { startEdit: options.startEdit !== false });
    return data;
  }

  async function handleNewNoteSubmit(ev) {
    ev.preventDefault();
    const nameInput = $('new-note-name');
    const errEl = $('new-note-error');
    const okBtn = $('new-note-ok');
    const validated = validateNewNotePath(nameInput ? nameInput.value : '');
    if (errEl) errEl.textContent = '';
    if (validated.error) {
      if (errEl) errEl.textContent = validated.error;
      return;
    }
    if (findNoteByPath(validated.path)) {
      if (errEl) errEl.textContent = '同名笔记已存在：' + validated.path;
      return;
    }
    if (okBtn) okBtn.disabled = true;
    try {
      await createNoteAtPath(validated.path, '', '', { startEdit: true });
      closeNewNoteDialog();
    } catch (err) {
      if (errEl) errEl.textContent = api.errorText(err);
    } finally {
      if (okBtn) okBtn.disabled = false;
    }
  }

  async function handleUnresolvedClick(sourcePath, item) {
    const target = String(item && item.target ? item.target : '').trim();
    if (!target) {
      api.notify('链接目标为空，无法创建笔记', true);
      return;
    }
    const createPath = resolveCreatePath(sourcePath, target);
    if (!createPath) {
      api.notify('无法确定新笔记路径：' + target, true);
      return;
    }
    const existing = findNoteByPath(createPath);
    if (existing) {
      openNote(String(existing.path), item.heading || '');
      return;
    }
    if (!window.confirm('未找到笔记“' + target + '”，是否创建新笔记“' + createPath + '”并打开？')) return;
    try {
      await createNoteAtPath(createPath, '', item.heading || '', { startEdit: true });
    } catch (err) {
      if (err && err.status === 409) {
        api.notify('目标已存在：' + createPath + '，正在刷新索引', true);
        await loadIndex();
        const found = findNoteByPath(createPath);
        if (found) openNote(String(found.path), item.heading || '');
      } else {
        api.notify('创建笔记失败：' + api.errorText(err), true);
      }
    }
  }

  /* ---------- Graph controller ---------- */

  function createGraphController() {
    const canvas = $('graph-canvas');
    const wrap = $('graph-canvas-wrap');
    const tooltip = $('graph-tooltip');
    const emptyEl = $('graph-empty');
    const g = {
      active: false,
      nodes: [],
      edges: [],
      nodeMap: new Map(),
      visibleNodes: [],
      visibleEdges: [],
      pos: new Map(),
      pinned: new Set(),
      view: { x: 0, y: 0, scale: 1 },
      width: 0,
      height: 0,
      dpr: 1,
      query: '',
      showAttachments: false,
      showUnresolved: true,
      showArrows: false,
      showOrphans: true,
      localOnly: false,
      hoverId: '',
      drag: null,
      listeners: [],
      resizeObs: null,
      winResize: null,
      media: null,
      mediaHandler: null,
      rafId: 0,
      hasLayout: false,
      layoutSignal: '',
      dataInitialized: false,
      viewReady: false,
    };

    function addListener(target, type, handler, opts) {
      if (!target) return;
      target.addEventListener(type, handler, opts);
      const capture = !!(opts && (opts === true || opts.capture));
      g.listeners.push({ target: target, type: type, handler: handler, capture: capture });
    }

    function removeListeners() {
      g.listeners.forEach(function (entry) {
        try {
          entry.target.removeEventListener(entry.type, entry.handler, entry.capture);
        } catch (err) {
          void err;
        }
      });
      g.listeners = [];
    }

    function degreeOf(node) {
      if (!node) return 0;
      if (typeof node.degree === 'number' && isFinite(node.degree)) return node.degree;
      let count = 0;
      const id = String(node.id);
      g.edges.forEach(function (edge) {
        if (String(edge.source) === id || String(edge.target) === id) count += 1;
      });
      return count;
    }

    function nodeRadius(node) {
      const degree = Math.max(0, degreeOf(node));
      const base = 4 + Math.min(12, Math.sqrt(degree) * 3.6);
      if (node.kind === 'unresolved') return Math.max(4, base * 0.85);
      return node.kind === 'attachment' ? Math.max(4, base * 0.85) : base;
    }

    function nodeColor(node) {
      if (!node) return GRAPH_PALETTE[0];
      if (node.kind === 'unresolved') return '#8b949e';
      if (node.kind === 'attachment') return '#b08968';
      const tags = Array.isArray(node.tags) ? node.tags : [];
      if (tags.length) {
        return GRAPH_PALETTE[hashString(String(tags[0]).toLowerCase()) % GRAPH_PALETTE.length];
      }
      const folder = dirname(String(node.path || node.id || ''));
      return GRAPH_PALETTE[hashString(folder || '/') % GRAPH_PALETTE.length];
    }

    function readThemeColors() {
      const cs = window.getComputedStyle(document.documentElement);
      function read(name, fallback) {
        const value = cs.getPropertyValue(name);
        const trimmed = value ? value.trim() : '';
        return trimmed || fallback;
      }
      return {
        text: read('--text', '#1c2430'),
        muted: read('--muted', '#64748b'),
        edge: read('--border', '#d9e0e8'),
        primary: read('--primary', '#2563eb'),
        bg: read('--surface-2', '#f8fafc'),
      };
    }

    function runForceLayout() {
      const nodes = g.nodes;
      const count = nodes.length;
      if (!count) return;
      const indexById = new Map();
      nodes.forEach(function (node, idx) {
        indexById.set(String(node.id), idx);
      });
      const xs = new Float64Array(count);
      const ys = new Float64Array(count);
      const vx = new Float64Array(count);
      const vy = new Float64Array(count);
      const locked = new Uint8Array(count);
      nodes.forEach(function (node, idx) {
        const point = g.pos.get(node.id) || { x: 0, y: 0 };
        xs[idx] = point.x;
        ys[idx] = point.y;
        if (g.pinned.has(node.id)) locked[idx] = 1;
      });
      const edgeIdx = [];
      g.edges.forEach(function (edge) {
        const a = indexById.get(String(edge.source));
        const b = indexById.get(String(edge.target));
        if (a !== undefined && b !== undefined && a !== b) edgeIdx.push([a, b]);
      });
      // Large vaults (Obsidian imports) use a spatial grid so repulsion is
      // local rather than O(n^2): 1200+ nodes render in well under a second.
      const large = count > 300;
      const iterations = large ? 70 : (count <= 80 ? 200 : (count <= 200 ? 140 : 90));
      const repulsion = large ? 3200 : 4600;
      const springLen = large ? 85 : 100;
      const springK = large ? 0.035 : 0.03;
      const gravity = large ? 0.004 : 0.006;
      const damping = 0.82;
      const cutoff2 = large ? 90000 : 640000; // 300^2 vs 800^2
      const cellSize = 300;
      for (let iter = 0; iter < iterations; iter += 1) {
        const fx = new Float64Array(count);
        const fy = new Float64Array(count);
        if (large) {
          const buckets = new Map();
          for (let i = 0; i < count; i += 1) {
            const key = Math.floor(xs[i] / cellSize) + ',' + Math.floor(ys[i] / cellSize);
            let arr = buckets.get(key);
            if (!arr) { arr = []; buckets.set(key, arr); }
            arr.push(i);
          }
          for (let i = 0; i < count; i += 1) {
            const cx = Math.floor(xs[i] / cellSize);
            const cy = Math.floor(ys[i] / cellSize);
            for (let dxCell = -1; dxCell <= 1; dxCell += 1) {
              for (let dyCell = -1; dyCell <= 1; dyCell += 1) {
                const arr = buckets.get((cx + dxCell) + ',' + (cy + dyCell));
                if (!arr) continue;
                for (let n = 0; n < arr.length; n += 1) {
                  const j = arr[n];
                  if (j <= i) continue;
                  let dx = xs[j] - xs[i];
                  let dy = ys[j] - ys[i];
                  let d2 = dx * dx + dy * dy;
                  if (d2 < 0.01) {
                    dx = (((i * 13 + j * 7) % 7) - 3) + 0.5;
                    dy = (((i * 5 + j * 11) % 7) - 3) + 0.5;
                    d2 = dx * dx + dy * dy;
                  }
                  if (d2 > cutoff2) continue;
                  const dist = Math.sqrt(d2);
                  const force = repulsion / d2;
                  const ux = dx / dist;
                  const uy = dy / dist;
                  fx[i] -= ux * force;
                  fy[i] -= uy * force;
                  fx[j] += ux * force;
                  fy[j] += uy * force;
                }
              }
            }
          }
        } else {
          for (let i = 0; i < count; i += 1) {
            for (let j = i + 1; j < count; j += 1) {
              let dx = xs[j] - xs[i];
              let dy = ys[j] - ys[i];
              let d2 = dx * dx + dy * dy;
              if (d2 < 0.01) {
                dx = (((i * 13 + j * 7) % 7) - 3) + 0.5;
                dy = (((i * 5 + j * 11) % 7) - 3) + 0.5;
                d2 = dx * dx + dy * dy;
              }
              if (d2 > cutoff2) continue;
              const dist = Math.sqrt(d2);
              const force = repulsion / d2;
              const ux = dx / dist;
              const uy = dy / dist;
              fx[i] -= ux * force;
              fy[i] -= uy * force;
              fx[j] += ux * force;
              fy[j] += uy * force;
            }
          }
        }
        for (let e = 0; e < edgeIdx.length; e += 1) {
          const a = edgeIdx[e][0];
          const b = edgeIdx[e][1];
          const dx = xs[b] - xs[a];
          const dy = ys[b] - ys[a];
          const dist = Math.sqrt(dx * dx + dy * dy);
          if (dist < 0.01) continue;
          const force = (dist - springLen) * springK;
          const ux = dx / dist;
          const uy = dy / dist;
          fx[a] += ux * force;
          fy[a] += uy * force;
          fx[b] -= ux * force;
          fy[b] -= uy * force;
        }
        for (let i = 0; i < count; i += 1) {
          fx[i] -= xs[i] * gravity;
          fy[i] -= ys[i] * gravity;
        }
        const cool = 1 - 0.65 * (iter / iterations);
        const maxStep = 14 * cool;
        for (let i = 0; i < count; i += 1) {
          if (locked[i]) continue;
          vx[i] = (vx[i] + fx[i]) * damping;
          vy[i] = (vy[i] + fy[i]) * damping;
          const speed = Math.sqrt(vx[i] * vx[i] + vy[i] * vy[i]);
          if (speed > maxStep && speed > 0) {
            vx[i] = (vx[i] / speed) * maxStep;
            vy[i] = (vy[i] / speed) * maxStep;
          }
          xs[i] += vx[i];
          ys[i] += vy[i];
        }
      }
      nodes.forEach(function (node, idx) {
        g.pos.set(node.id, { x: xs[idx], y: ys[idx] });
      });
    }

    function nodeMatchesQuery(node, tokens) {
      if (!tokens.length) return true;
      const tags = Array.isArray(node.tags) ? node.tags.map(function (tag) { return String(tag).toLowerCase(); }) : [];
      const title = String(node.title || '').toLowerCase();
      const path = String(node.path || node.id || '').toLowerCase();
      const aliases = Array.isArray(node.aliases) ? node.aliases.join(' ').toLowerCase() : '';
      const haystack = title + ' ' + path + ' ' + aliases + ' ' + tags.map(function (tag) { return '#' + tag; }).join(' ');
      for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        if (!token) continue;
        if (token.indexOf('tag:') === 0) {
          const wanted = token.slice(4).replace(/^#/, '');
          if (!wanted) return false;
          const tagHit = tags.some(function (tag) {
            return tag === wanted || tag.indexOf(wanted + '/') === 0;
          });
          if (!tagHit) return false;
        } else if (token.indexOf('path:') === 0) {
          const wanted = token.slice(5);
          if (!wanted || path.indexOf(wanted) === -1) return false;
        } else if (haystack.indexOf(token) === -1) {
          return false;
        }
      }
      return true;
    }

    function applyVisibility() {
      const localPath = currentPath && g.nodeMap.has(currentPath) ? currentPath : '';
      let baseNodes = g.nodes;
      let baseEdges = g.edges;
      if (g.localOnly && localPath) {
        const keep = new Set([localPath]);
        const queue = [localPath];
        while (queue.length) {
          const id = queue.pop();
          g.edges.forEach(function (edge) {
            const source = String(edge.source);
            const target = String(edge.target);
            if (source === id && !keep.has(target)) {
              keep.add(target);
              queue.push(target);
            } else if (target === id && !keep.has(source)) {
              keep.add(source);
              queue.push(source);
            }
          });
        }
        baseNodes = g.nodes.filter(function (node) { return keep.has(String(node.id)); });
        baseEdges = g.edges.filter(function (edge) {
          return keep.has(String(edge.source)) && keep.has(String(edge.target));
        });
      }
      if (!g.showAttachments) {
        baseNodes = baseNodes.filter(function (node) { return node.kind !== 'attachment'; });
      }
      if (!g.showUnresolved) {
        baseNodes = baseNodes.filter(function (node) { return node.kind !== 'unresolved'; });
      }
      if (!g.showOrphans) {
        baseNodes = baseNodes.filter(function (node) { return degreeOf(node) > 0; });
      }
      const tokens = g.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (tokens.length) {
        baseNodes = baseNodes.filter(function (node) { return nodeMatchesQuery(node, tokens); });
      }
      const visibleIds = new Set(baseNodes.map(function (node) { return String(node.id); }));
      g.visibleNodes = baseNodes;
      g.visibleEdges = baseEdges.filter(function (edge) {
        return visibleIds.has(String(edge.source)) && visibleIds.has(String(edge.target));
      });
    }

    function updateGraphStats() {
      const statsEl = $('graph-stats');
      if (!statsEl) return;
      const stats = indexData && indexData.stats ? indexData.stats : {};
      const noteCount = Number.isFinite(Number(stats.notes)) ? Number(stats.notes) : (indexData ? indexData.notes.length : 0);
      const edgeCount = Number.isFinite(Number(stats.edges)) ? Number(stats.edges) : (indexData ? indexData.graph.edges.length : 0);
      const unresolvedCount = Number.isFinite(Number(stats.unresolved)) ? Number(stats.unresolved) : (indexData ? indexData.unresolved.length : 0);
      let text = '笔记 ' + noteCount + ' · 边 ' + edgeCount + ' · 未解析 ' + unresolvedCount;
      if (indexData && g.visibleNodes.length !== g.nodes.length) {
        text += ' · 显示 ' + g.visibleNodes.length + ' 节点';
      }
      statsEl.textContent = text;
    }

    function renderUnresolvedList() {
      const listEl = $('graph-unresolved');
      if (!listEl) return;
      listEl.textContent = '';
      const items = indexData && Array.isArray(indexData.unresolved) ? indexData.unresolved : [];
      if (!items.length) {
        const li = document.createElement('li');
        li.className = 'muted small';
        li.textContent = '无未解析链接';
        listEl.appendChild(li);
        return;
      }
      const summary = document.createElement('li');
      summary.className = 'muted small';
      summary.textContent = '共 ' + items.length + ' 条未解析链接（点击创建笔记）';
      listEl.appendChild(summary);
      items.forEach(function (item) {
        const li = document.createElement('li');
        const label = (item.raw || ('[[' + (item.target || '') + ']]')) + ' ← ' + (item.from_title || item.from || '');
        const btn = button('notes-link-btn unresolved', label, function () {
          handleUnresolvedClick(item.from || '', item);
        });
        btn.title = '来源：' + String(item.from || '') + (item.target ? ' · 目标：' + String(item.target) : '');
        li.appendChild(btn);
        listEl.appendChild(li);
      });
    }

    function updateGraphEmpty() {
      if (!emptyEl) return;
      emptyEl.textContent = '';
      const noteCount = indexData && Array.isArray(indexData.notes) ? indexData.notes.length : 0;
      if (!noteCount) {
        emptyEl.appendChild(el('p', 'graph-empty-title', '还没有笔记'));
        emptyEl.appendChild(el('p', 'muted small', '创建第一篇笔记后即可在这里查看关系图谱。'));
        emptyEl.appendChild(button('btn primary', '新建第一篇笔记', function () {
          openNewNoteDialog();
        }));
        emptyEl.classList.remove('hidden');
        return;
      }
      if (!g.visibleNodes.length) {
        emptyEl.appendChild(el('p', 'graph-empty-title', '当前筛选条件下没有节点'));
        emptyEl.appendChild(el('p', 'muted small', '调整搜索内容或打开附件 / 孤立节点开关。'));
        emptyEl.classList.remove('hidden');
        return;
      }
      emptyEl.classList.add('hidden');
    }

    function showTooltip(node, px, py) {
      if (!tooltip) return;
      const parts = [String(node.title || node.id)];
      const nodePath = String(node.path || node.id || '');
      if (nodePath && nodePath !== String(node.title || '')) parts.push(nodePath);
      parts.push(node.kind === 'attachment' ? '附件' : (node.kind === 'unresolved' ? '未解析链接（点击创建）' : '笔记'));
      parts.push('连接 ' + String(degreeOf(node)));
      const tags = Array.isArray(node.tags) ? node.tags : [];
      if (tags.length) parts.push('#' + tags.slice(0, 4).join(' #'));
      tooltip.textContent = parts.join(' · ');
      tooltip.classList.remove('hidden');
      const tw = tooltip.offsetWidth || 220;
      const th = tooltip.offsetHeight || 30;
      const maxLeft = Math.max(4, g.width - tw - 8);
      const maxTop = Math.max(4, g.height - th - 8);
      tooltip.style.left = Math.min(Math.max(4, px + 14), maxLeft) + 'px';
      tooltip.style.top = Math.min(Math.max(4, py + 14), maxTop) + 'px';
    }

    function hideTooltip() {
      if (!tooltip) return;
      tooltip.classList.add('hidden');
    }

    function nodeAt(px, py) {
      const scale = g.view.scale;
      for (let i = g.visibleNodes.length - 1; i >= 0; i -= 1) {
        const node = g.visibleNodes[i];
        const point = g.pos.get(node.id);
        if (!point) continue;
        const sx = point.x * scale + g.view.x;
        const sy = point.y * scale + g.view.y;
        const r = Math.max(4, nodeRadius(node) * Math.min(1.6, Math.max(0.7, scale))) + 5;
        const dx = px - sx;
        const dy = py - sy;
        if (dx * dx + dy * dy <= r * r) return node;
      }
      return null;
    }

    function draw() {
      if (!canvas) return;
      if (!g.width || !g.height) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(g.dpr, 0, 0, g.dpr, 0, 0);
      ctx.clearRect(0, 0, g.width, g.height);
      const colors = readThemeColors();
      const scale = g.view.scale;
      const hover = g.hoverId ? g.nodeMap.get(g.hoverId) : null;
      const neighborIds = new Set();
      if (hover) {
        neighborIds.add(String(hover.id));
        g.edges.forEach(function (edge) {
          if (String(edge.source) === String(hover.id)) neighborIds.add(String(edge.target));
          if (String(edge.target) === String(hover.id)) neighborIds.add(String(edge.source));
        });
      }
      // Edges first (highlighted last).
      const edges = g.visibleEdges.slice().sort(function (a, b) {
        const ah = hover && (String(a.source) === String(hover.id) || String(a.target) === String(hover.id)) ? 1 : 0;
        const bh = hover && (String(b.source) === String(hover.id) || String(b.target) === String(hover.id)) ? 1 : 0;
        return ah - bh;
      });
      edges.forEach(function (edge) {
        const pa = g.pos.get(String(edge.source));
        const pb = g.pos.get(String(edge.target));
        if (!pa || !pb) return;
        const x1 = pa.x * scale + g.view.x;
        const y1 = pa.y * scale + g.view.y;
        const x2 = pb.x * scale + g.view.x;
        const y2 = pb.y * scale + g.view.y;
        const highlighted = !!(hover && (String(edge.source) === String(hover.id) || String(edge.target) === String(hover.id)));
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        if (edge.unresolved) ctx.setLineDash([4, 4]);
        ctx.globalAlpha = highlighted ? 0.95 : (hover ? 0.18 : (edge.unresolved ? 0.35 : 0.55));
        ctx.strokeStyle = highlighted ? colors.primary : colors.edge;
        ctx.lineWidth = highlighted ? 2 : 1;
        ctx.stroke();
        ctx.setLineDash([]);
        if (g.showArrows) {
          const dx = x2 - x1;
          const dy = y2 - y1;
          const len = Math.sqrt(dx * dx + dy * dy);
          if (len > 6) {
            const ux = dx / len;
            const uy = dy / len;
            const targetNode = g.nodeMap.get(String(edge.target));
            const targetR = targetNode ? Math.max(3, nodeRadius(targetNode) * Math.min(1.6, Math.max(0.7, scale))) : 4;
            const tipX = x2 - ux * (targetR + 1);
            const tipY = y2 - uy * (targetR + 1);
            const ah = 6;
            ctx.beginPath();
            ctx.moveTo(tipX, tipY);
            ctx.lineTo(tipX - ux * ah - uy * ah * 0.55, tipY - uy * ah + ux * ah * 0.55);
            ctx.lineTo(tipX - ux * ah + uy * ah * 0.55, tipY - uy * ah - ux * ah * 0.55);
            ctx.closePath();
            ctx.fillStyle = highlighted ? colors.primary : colors.edge;
            ctx.fill();
          }
        }
      });
      ctx.globalAlpha = 1;
      const visibleCount = g.visibleNodes.length;
      const showAllLabels = visibleCount <= 140;
      let labelIds = null;
      if (!showAllLabels) {
        // Obsidian fades most labels when zoomed out; keep the highest-degree
        // nodes labelled and reveal more as the user zooms in.
        const zoom = g.view.scale;
        const budget = visibleCount > 800
          ? (zoom >= 1.4 ? 180 : (zoom >= 0.8 ? 80 : 32))
          : (zoom >= 1.4 ? 240 : 140);
        labelIds = new Set(g.visibleNodes.slice().sort(function (a, b) {
          return degreeOf(b) - degreeOf(a);
        }).slice(0, budget).map(function (node) { return String(node.id); }));
      }
      g.visibleNodes.forEach(function (node) {
        const point = g.pos.get(node.id);
        if (!point) return;
        const sx = point.x * scale + g.view.x;
        const sy = point.y * scale + g.view.y;
        const r = Math.max(3, nodeRadius(node) * Math.min(1.6, Math.max(0.7, scale)));
        if (sx + r + 80 < 0 || sy + r + 40 < 0 || sx - r - 80 > g.width || sy - r - 40 > g.height) return;
        const dimmed = !!(hover && !neighborIds.has(String(node.id)));
        ctx.globalAlpha = dimmed ? 0.22 : 1;
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        if (node.kind === 'unresolved') {
          ctx.setLineDash([3, 3]);
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = colors.muted;
          ctx.stroke();
          ctx.setLineDash([]);
        } else {
          ctx.fillStyle = nodeColor(node);
          ctx.fill();
          if (node.kind === 'attachment') {
            ctx.lineWidth = 1.5;
            ctx.strokeStyle = colors.bg;
            ctx.stroke();
          }
        }
        const isCurrent = currentPath && String(node.id) === currentPath;
        if (isCurrent) {
          ctx.beginPath();
          ctx.arc(sx, sy, r + 3, 0, Math.PI * 2);
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = colors.primary;
          ctx.stroke();
        }
        if (hover && String(node.id) === String(hover.id)) {
          ctx.beginPath();
          ctx.arc(sx, sy, r + 2, 0, Math.PI * 2);
          ctx.lineWidth = 2;
          ctx.strokeStyle = colors.text;
          ctx.stroke();
        }
        const labelWanted = showAllLabels || isCurrent || (hover && String(node.id) === String(hover.id))
          || !!(labelIds && labelIds.has(String(node.id)));
        if (labelWanted && !dimmed) {
          const label = String(node.title || basename(node.path || node.id) || node.id);
          const clipped = label.length > 24 ? label.slice(0, 23) + '…' : label;
          ctx.globalAlpha = 0.92;
          ctx.fillStyle = colors.text;
          ctx.font = '11px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'top';
          ctx.fillText(clipped, sx, sy + r + 4);
        }
      });
      ctx.globalAlpha = 1;
    }

    function scheduleDraw() {
      if (!g.active) return;
      if (g.rafId) return;
      g.rafId = window.requestAnimationFrame(function () {
        g.rafId = 0;
        if (!g.active) return;
        draw();
      });
    }

    function resize() {
      if (!wrap || !canvas) return;
      const rect = wrap.getBoundingClientRect();
      const w = Math.max(1, Math.floor(rect.width));
      const h = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      g.width = w;
      g.height = h;
      g.dpr = dpr;
      const pixelW = Math.max(1, Math.round(w * dpr));
      const pixelH = Math.max(1, Math.round(h * dpr));
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW;
        canvas.height = pixelH;
      }
    }

    function fitView() {
      if (!g.width || !g.height) return false;
      const nodes = g.visibleNodes;
      if (!nodes.length) {
        g.view = { x: g.width / 2, y: g.height / 2, scale: 1 };
        return true;
      }
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      nodes.forEach(function (node) {
        const point = g.pos.get(node.id);
        if (!point) return;
        if (point.x < minX) minX = point.x;
        if (point.x > maxX) maxX = point.x;
        if (point.y < minY) minY = point.y;
        if (point.y > maxY) maxY = point.y;
      });
      if (!isFinite(minX) || !isFinite(maxX)) {
        g.view = { x: g.width / 2, y: g.height / 2, scale: 1 };
        return true;
      }
      const pad = 48;
      const spanX = Math.max(1, maxX - minX);
      const spanY = Math.max(1, maxY - minY);
      let scale;
      if (nodes.length === 1) {
        scale = 1.2;
      } else {
        scale = Math.min((g.width - pad * 2) / spanX, (g.height - pad * 2) / spanY);
      }
      if (!isFinite(scale) || scale <= 0) scale = 1;
      scale = Math.min(2.5, Math.max(0.25, scale));
      g.view.scale = scale;
      g.view.x = g.width / 2 - ((minX + maxX) / 2) * scale;
      g.view.y = g.height / 2 - ((minY + maxY) / 2) * scale;
      return true;
    }

    function zoomAt(px, py, factor) {
      const oldScale = g.view.scale;
      const nextScale = Math.min(4, Math.max(0.2, oldScale * factor));
      if (nextScale === oldScale) return;
      const worldX = (px - g.view.x) / oldScale;
      const worldY = (py - g.view.y) / oldScale;
      g.view.scale = nextScale;
      g.view.x = px - worldX * nextScale;
      g.view.y = py - worldY * nextScale;
      scheduleDraw();
    }

    function activateGraphNode(node) {
      if (!node) return;
      if (node.kind === 'unresolved') {
        const item = node.item || {};
        handleUnresolvedClick(node.fromPath || item.from || '', item);
        return;
      }
      const nodePath = String(node.path || node.id || '');
      if (!nodePath) return;
      if (node.kind === 'attachment') {
        handleAttachmentOpen(nodePath);
        return;
      }
      if (api.switchView) api.switchView('notes');
      openNote(nodePath);
    }

    function eventPoint(ev) {
      const rect = canvas.getBoundingClientRect();
      return { px: ev.clientX - rect.left, py: ev.clientY - rect.top };
    }

    function onPointerDown(ev) {
      if (!g.active) return;
      if (ev.button !== undefined && ev.button !== 0) return;
      const p = eventPoint(ev);
      const node = nodeAt(p.px, p.py);
      const worldX = (p.px - g.view.x) / g.view.scale;
      const worldY = (p.py - g.view.y) / g.view.scale;
      let nodePos = null;
      if (node) nodePos = g.pos.get(node.id) || null;
      g.drag = {
        pointerId: ev.pointerId,
        node: node,
        startX: ev.clientX,
        startY: ev.clientY,
        originX: g.view.x,
        originY: g.view.y,
        grabDX: nodePos ? nodePos.x - worldX : 0,
        grabDY: nodePos ? nodePos.y - worldY : 0,
        moved: false,
      };
      try {
        canvas.setPointerCapture(ev.pointerId);
      } catch (err) {
        void err;
      }
      canvas.classList.add('dragging');
    }

    function onPointerMove(ev) {
      if (!g.active) return;
      const p = eventPoint(ev);
      if (g.drag) {
        const dx = ev.clientX - g.drag.startX;
        const dy = ev.clientY - g.drag.startY;
        if (Math.abs(dx) + Math.abs(dy) > 3) g.drag.moved = true;
        if (g.drag.moved) {
          if (g.drag.node) {
            const worldX = (p.px - g.view.x) / g.view.scale + g.drag.grabDX;
            const worldY = (p.py - g.view.y) / g.view.scale + g.drag.grabDY;
            g.pos.set(g.drag.node.id, { x: worldX, y: worldY });
            g.pinned.add(g.drag.node.id);
          } else {
            g.view.x = g.drag.originX + dx;
            g.view.y = g.drag.originY + dy;
          }
          hideTooltip();
          scheduleDraw();
          return;
        }
      }
      const node = nodeAt(p.px, p.py);
      const nextHover = node ? String(node.id) : '';
      if (nextHover !== g.hoverId) {
        g.hoverId = nextHover;
        scheduleDraw();
      }
      canvas.style.cursor = node ? 'pointer' : 'grab';
      if (node) showTooltip(node, p.px, p.py);
      else hideTooltip();
    }

    function finishPointer(ev) {
      if (!g.drag) return;
      const drag = g.drag;
      g.drag = null;
      canvas.classList.remove('dragging');
      try {
        canvas.releasePointerCapture(ev.pointerId);
      } catch (err) {
        void err;
      }
      if (!drag.moved && drag.node) {
        activateGraphNode(drag.node);
      }
      scheduleDraw();
    }

    function onPointerUp(ev) {
      if (!g.active) return;
      finishPointer(ev);
    }

    function onPointerCancel(ev) {
      if (!g.drag) return;
      const drag = g.drag;
      g.drag = null;
      canvas.classList.remove('dragging');
      try {
        canvas.releasePointerCapture(ev.pointerId);
      } catch (err) {
        void err;
      }
      if (drag && drag.pointerId !== undefined) {
        // no-op; pointer capture released
      }
      scheduleDraw();
    }

    function onPointerLeave() {
      if (g.drag) return;
      if (g.hoverId) {
        g.hoverId = '';
        scheduleDraw();
      }
      hideTooltip();
      if (canvas) canvas.style.cursor = 'grab';
    }

    function onWheel(ev) {
      if (!g.active) return;
      ev.preventDefault();
      const p = eventPoint(ev);
      zoomAt(p.px, p.py, ev.deltaY < 0 ? 1.12 : (1 / 1.12));
    }

    function onKeyDown(ev) {
      if (!g.active) return;
      if (ev.key === '+' || ev.key === '=') {
        ev.preventDefault();
        zoomAt(g.width / 2, g.height / 2, 1.2);
      } else if (ev.key === '-') {
        ev.preventDefault();
        zoomAt(g.width / 2, g.height / 2, 1 / 1.2);
      } else if (ev.key === '0') {
        ev.preventDefault();
        resetView();
      }
    }

    function onSearchInput() {
      const input = $('graph-search');
      g.query = input ? String(input.value || '') : '';
      applyVisibility();
      updateGraphEmpty();
      updateGraphStats();
      scheduleDraw();
    }

    function onAttachChange() {
      const cb = $('graph-show-attachments');
      g.showAttachments = cb ? !!cb.checked : false;
      applyVisibility();
      updateGraphEmpty();
      updateGraphStats();
      scheduleDraw();
    }

    function onUnresolvedChange() {
      const cb = $('graph-show-unresolved');
      g.showUnresolved = cb ? !!cb.checked : true;
      applyVisibility();
      updateGraphEmpty();
      updateGraphStats();
      scheduleDraw();
    }

    function onArrowChange() {
      const cb = $('graph-show-arrows');
      g.showArrows = cb ? !!cb.checked : false;
      scheduleDraw();
    }

    function onOrphanChange() {
      const cb = $('graph-show-orphans');
      g.showOrphans = cb ? !!cb.checked : true;
      applyVisibility();
      updateGraphEmpty();
      updateGraphStats();
      scheduleDraw();
    }

    function onLocalChange() {
      const cb = $('graph-local-mode');
      const want = cb ? !!cb.checked : false;
      const localPath = currentPath && g.nodeMap.has(currentPath) ? currentPath : '';
      if (want && !localPath) {
        if (cb) cb.checked = false;
        g.localOnly = false;
        api.notify('请先打开一篇笔记再使用局部图谱', true);
        return;
      }
      g.localOnly = want && !!localPath;
      applyVisibility();
      updateGraphEmpty();
      updateGraphStats();
      scheduleDraw();
    }

    function resetView() {
      g.hoverId = '';
      hideTooltip();
      g.viewReady = false;
      fitView();
      g.viewReady = true;
      scheduleDraw();
    }

    function onResetClick() {
      resetView();
    }

    function onRefreshClick() {
      loadIndex();
    }

    function syncControls() {
      const attach = $('graph-show-attachments');
      if (attach) attach.checked = g.showAttachments;
      const orphans = $('graph-show-orphans');
      if (orphans) orphans.checked = g.showOrphans;
      const unresolved = $('graph-show-unresolved');
      if (unresolved) unresolved.checked = g.showUnresolved;
      const arrows = $('graph-show-arrows');
      if (arrows) arrows.checked = g.showArrows;
      const local = $('graph-local-mode');
      if (local) {
        const canLocal = !!(currentPath && g.nodeMap.has(currentPath));
        local.disabled = !canLocal;
        if (!canLocal) g.localOnly = false;
        local.checked = !!(g.localOnly && canLocal);
      }
      const search = $('graph-search');
      if (search && search.value !== g.query) search.value = g.query;
    }

    function bindGraphListeners() {
      addListener(canvas, 'pointerdown', onPointerDown);
      addListener(canvas, 'pointermove', onPointerMove);
      addListener(canvas, 'pointerup', onPointerUp);
      addListener(canvas, 'pointercancel', onPointerCancel);
      addListener(canvas, 'pointerleave', onPointerLeave);
      addListener(canvas, 'wheel', onWheel, { passive: false });
      addListener(canvas, 'keydown', onKeyDown);
      addListener($('graph-search'), 'input', onSearchInput);
      addListener($('graph-show-attachments'), 'change', onAttachChange);
      addListener($('graph-show-unresolved'), 'change', onUnresolvedChange);
      addListener($('graph-show-orphans'), 'change', onOrphanChange);
      addListener($('graph-show-arrows'), 'change', onArrowChange);
      addListener($('graph-local-mode'), 'change', onLocalChange);
      addListener($('graph-reset'), 'click', onResetClick);
      addListener($('graph-refresh'), 'click', onRefreshClick);
    }

    function activate() {
      if (!canvas || !wrap) return;
      if (g.active) {
        resize();
        scheduleDraw();
        return;
      }
      g.active = true;
      bindGraphListeners();
      if (typeof ResizeObserver !== 'undefined' && !g.resizeObs) {
        g.resizeObs = new ResizeObserver(function () {
          if (!g.active) return;
          resize();
          scheduleDraw();
        });
        g.resizeObs.observe(wrap);
      }
      g.winResize = function () {
        if (!g.active) return;
        resize();
        scheduleDraw();
      };
      window.addEventListener('resize', g.winResize);
      if (window.matchMedia) {
        try {
          g.media = window.matchMedia('(prefers-color-scheme: dark)');
          g.mediaHandler = function () {
            if (g.active) scheduleDraw();
          };
          if (g.media.addEventListener) g.media.addEventListener('change', g.mediaHandler);
          else if (g.media.addListener) g.media.addListener(g.mediaHandler);
        } catch (err) {
          g.media = null;
          g.mediaHandler = null;
        }
      }
      syncControls();
      applyVisibility();
      updateGraphEmpty();
      updateGraphStats();
      renderUnresolvedList();
      resize();
      if (!g.viewReady && g.visibleNodes.length) {
        fitView();
        g.viewReady = true;
      }
      if (canvas) canvas.style.cursor = 'grab';
      scheduleDraw();
    }

    function deactivate() {
      if (!g.active) return;
      g.active = false;
      if (g.rafId) {
        window.cancelAnimationFrame(g.rafId);
        g.rafId = 0;
      }
      removeListeners();
      if (g.resizeObs) {
        try {
          g.resizeObs.disconnect();
        } catch (err) {
          void err;
        }
        g.resizeObs = null;
      }
      if (g.winResize) {
        window.removeEventListener('resize', g.winResize);
        g.winResize = null;
      }
      if (g.media) {
        try {
          if (g.mediaHandler) {
            if (g.media.removeEventListener) g.media.removeEventListener('change', g.mediaHandler);
            else if (g.media.removeListener) g.media.removeListener(g.mediaHandler);
          }
        } catch (err) {
          void err;
        }
        g.media = null;
        g.mediaHandler = null;
      }
      if (g.drag && canvas) {
        try {
          canvas.releasePointerCapture(g.drag.pointerId);
        } catch (err) {
          void err;
        }
      }
      g.drag = null;
      g.hoverId = '';
      hideTooltip();
      if (canvas) canvas.classList.remove('dragging');
    }

    function setData(data) {
      const src = data && data.graph ? data.graph : { nodes: [], edges: [] };
      const nodes = (Array.isArray(src.nodes) ? src.nodes : []).slice();
      const edges = (Array.isArray(src.edges) ? src.edges : []).slice().filter(function (edge) {
        return edge && edge.source !== undefined && edge.target !== undefined;
      });
      // Obsidian graph with hideUnresolved=false shows unresolved links as ghost nodes.
      const unresolvedItems = data && Array.isArray(data.unresolved) ? data.unresolved : [];
      if (unresolvedItems.length) {
        const noteIds = new Set(nodes.map(function (n) {
          return String(n && n.id !== undefined ? n.id : ((n && n.path) || ''));
        }));
        const ghosts = new Map();
        const seenGhostEdges = new Set();
        unresolvedItems.forEach(function (item) {
          const target = String(item && item.target !== undefined ? item.target : '').trim();
          const from = String(item && item.from !== undefined ? item.from : '');
          if (!target || !from || !noteIds.has(from)) return;
          const gid = 'unresolved:' + target;
          let gn = ghosts.get(gid);
          if (!gn) {
            gn = { id: gid, path: '', title: target, kind: 'unresolved', tags: [], aliases: [], degree: 0, size: 0, fromPath: from, item: item };
            ghosts.set(gid, gn);
          }
          const ek = from + '\u0001' + gid;
          if (seenGhostEdges.has(ek)) return;
          seenGhostEdges.add(ek);
          gn.degree += 1;
          edges.push({ source: from, target: gid, kind: 'unresolved', embed: false, alias: String(item.alias || ''), heading: String(item.heading || '') });
        });
        ghosts.forEach(function (gn) { nodes.push(gn); });
      }
      nodes.sort(function (a, b) {
        return String(a && a.id !== undefined ? a.id : '').localeCompare(String(b && b.id !== undefined ? b.id : ''));
      });
      g.nodes = nodes;
      g.edges = edges;
      g.nodeMap = new Map();
      nodes.forEach(function (node) {
        const id = String(node.id !== undefined ? node.id : node.path || '');
        g.nodeMap.set(id, node);
      });
      for (const id of Array.from(g.pos.keys())) {
        if (!g.nodeMap.has(id)) {
          g.pos.delete(id);
          g.pinned.delete(id);
        }
      }
      nodes.forEach(function (node, idx) {
        const id = String(node.id !== undefined ? node.id : node.path || '');
        if (g.pos.has(id)) return;
        const hash = hashString(id);
        const angle = idx * GOLDEN_ANGLE + ((hash % 1000) / 1000) * 0.6;
        const large = nodes.length > 300;
        const radius = (large ? 40 : 30) + (large ? 34 : 24) * Math.sqrt(idx + 1) + (hash % 17);
        g.pos.set(id, { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
      });
      const idsKey = nodes.map(function (node) { return String(node.id !== undefined ? node.id : node.path || ''); }).join('\u0000');
      const edgesKey = edges.map(function (edge) {
        return String(edge.source) + '\u0001' + String(edge.target) + '\u0001' + String(edge.kind || '');
      }).sort().join('\u0000');
      const signal = idsKey + '\u0002' + edgesKey;
      if (!g.hasLayout || signal !== g.layoutSignal) {
        runForceLayout();
        g.hasLayout = true;
        g.layoutSignal = signal;
        if (!g.dataInitialized) {
          g.dataInitialized = true;
          g.viewReady = false;
        }
      }
      syncControls();
      applyVisibility();
      updateGraphEmpty();
      updateGraphStats();
      renderUnresolvedList();
      if (g.active) {
        resize();
        if (!g.viewReady && g.visibleNodes.length) {
          fitView();
          g.viewReady = true;
        }
        scheduleDraw();
      }
    }

    function reset() {
      deactivate();
      g.nodes = [];
      g.edges = [];
      g.nodeMap = new Map();
      g.visibleNodes = [];
      g.visibleEdges = [];
      g.pos = new Map();
      g.pinned = new Set();
      g.view = { x: 0, y: 0, scale: 1 };
      g.query = '';
      g.showAttachments = false;
      g.showUnresolved = true;
      g.showArrows = false;
      g.showOrphans = true;
      g.localOnly = false;
      g.hasLayout = false;
      g.layoutSignal = '';
      g.dataInitialized = false;
      g.viewReady = false;
      const search = $('graph-search');
      if (search) search.value = '';
      syncControls();
      updateGraphStats();
      renderUnresolvedList();
      updateGraphEmpty();
      hideTooltip();
      if (canvas) {
        try {
          const ctx = canvas.getContext('2d');
          if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
        } catch (err) {
          void err;
        }
      }
    }

    return {
      activate: activate,
      deactivate: deactivate,
      setData: setData,
      reset: reset,
      resetView: resetView,
      scheduleDraw: scheduleDraw,
      onThemeChange: function () {
        if (g.active) scheduleDraw();
      },
    };
  }

  /* ---------- View lifecycle ---------- */

  function bindNotesEvents() {
    const newBtn = $('notes-new-btn');
    if (newBtn) newBtn.addEventListener('click', openNewNoteDialog);

    const search = $('notes-search');
    if (search) {
      search.addEventListener('input', function () {
        listQuery = String(search.value || '');
        renderNoteList();
      });
    }
    bindSortMenuEvents();

    const editBtn = $('notes-edit-btn');
    if (editBtn) editBtn.addEventListener('click', enterEditMode);

    const previewBtn = $('notes-preview-btn');
    if (previewBtn) previewBtn.addEventListener('click', leaveEditMode);

    const saveBtn = $('notes-save-btn');
    if (saveBtn) saveBtn.addEventListener('click', saveCurrentNote);

    const cancelBtn = $('notes-cancel-btn');
    if (cancelBtn) cancelBtn.addEventListener('click', cancelEdit);

    const editor = $('notes-editor');
    if (editor) {
      editor.addEventListener('input', function () {
        editDirty = editor.value !== currentContent;
      });
      editor.addEventListener('keydown', function (ev) {
        if ((ev.ctrlKey || ev.metaKey) && String(ev.key || '').toLowerCase() === 's') {
          ev.preventDefault();
          saveCurrentNote();
        }
      });
    }

    const newNoteForm = $('form-new-note');
    if (newNoteForm) newNoteForm.addEventListener('submit', handleNewNoteSubmit);

    const newNoteCancel = $('new-note-cancel');
    if (newNoteCancel) newNoteCancel.addEventListener('click', closeNewNoteDialog);
  }

  async function enter(view) {
    const next = view === 'notes' || view === 'graph' ? view : 'files';
    activeView = next;
    if (next !== 'graph' && graphController) graphController.deactivate();
    if (next === 'notes') {
      if (!indexData) {
        await loadIndex();
      } else {
        loadIndex();
      }
      if (!currentPath) renderPlaceholder();
    } else if (next === 'graph') {
      if (!indexData) await loadIndex();
      else loadIndex();
      if (graphController) graphController.activate();
    } else if (graphController) {
      graphController.deactivate();
    }
  }

  function reset() {
    openSeq += 1;
    indexData = null;
    indexError = '';
    indexPromise = null;
    notesByPath = new Map();
    notesByPathLower = new Map();
    graphNodesLower = new Map();
    currentPath = '';
    currentNote = null;
    currentContent = '';
    currentVersionId = '';
    currentMeta = null;
    currentAnchors = new Map();
    noteLoading = false;
    editMode = false;
    editDirty = false;
    saveBusy = false;
    listQuery = '';
    activeView = 'files';
    const search = $('notes-search');
    if (search) search.value = '';
    setSortMenuOpen(false);
    const editor = $('notes-editor');
    if (editor) {
      editor.value = '';
      editor.classList.add('hidden');
    }
    closeNewNoteDialog();
    setNotesStatus('', false);
    if (graphController) graphController.reset();
    renderNoteList();
    renderPlaceholder();
    updateToolbar();
  }

  function init(options) {
    api = options || {};
    bindNotesEvents();
    graphController = createGraphController();
    renderNoteList();
    renderPlaceholder();
    updateToolbar();
    notesModuleApi = {
      enter: enter,
      reset: reset,
      openNote: function (path, heading, opts) {
        return openNote(path, heading, opts);
      },
      onThemeChange: function () {
        if (graphController) graphController.onThemeChange();
      },
      refresh: function () {
        return loadIndex();
      },
    };
    return notesModuleApi;
  }

  window.OpenDocsNotes = {
    init: init,
  };
})();
