/* Office 2019 启动中心 */
import { h, qs, qsa, on, delegate, esc, fmtDate, timeAgo } from '../core/dom.js';
import { icon, appLetter } from '../core/icons.js';
import { api, listDocuments, createDocument, getDocument, updateDocument, deleteDocument, duplicateDocument, getRecent, touchRecent, dropRecent, importDocument } from '../core/api.js';
import { APPS } from './registry.js';

const TILES = [
  { kind: 'word', name: 'Word', sub: '写文档、排版与打印', cls: 'tile-word', on: true },
  { kind: 'excel', name: 'Excel', sub: '表格、公式与图表', cls: 'tile-excel', on: true },
  { kind: 'powerpoint', name: 'PowerPoint', sub: '幻灯片与放映', cls: 'tile-ppt', on: true },
  { kind: 'publisher', name: 'Publisher', sub: '页面排版与出版', cls: 'tile-publisher', on: true },
  { kind: 'onenote', name: 'OneNote', sub: '笔记本与页面', cls: 'tile-onenote', on: true },
  { kind: 'outlook', name: 'Outlook', sub: '邮件与日历', cls: 'tile-outlook', on: true },
  { kind: 'access', name: 'Access', sub: '数据库与表', cls: 'tile-access', on: true },
];

export class Hub {
  constructor({ config }) {
    this.config = config || {};
    this.docs = [];
    this.filter = '';
  }

  mount(root) {
    document.body.dataset.app = 'hub';
    this.root = root;
    this.renderShell();
    this.load();
  }

  destroy() { if (this.searchTimer) clearTimeout(this.searchTimer); }

  renderShell() {
    this.root.innerHTML = `
      <div class="hub">
        <div class="hub-top">
          <div class="hub-logo"><span class="mark"><svg viewBox="0 0 32 32" aria-hidden="true"><text x="16" y="23" text-anchor="middle" font-family="Segoe UI,Arial" font-size="20" font-weight="700" fill="#fff">O</text></svg></span><b>Office</b> <span>2019</span></div>
          <div class="hub-search">${icon('search', 15)}<input id="hub-search" placeholder="搜索文档和模板" aria-label="搜索文档和模板"></div>
          <div class="hub-account">
            <span class="pill ${this.config.edition === 'dev' ? 'orange' : 'green'}">${esc(this.config.edition || 'local')}</span>
            <button class="btn ghost" id="hub-docs-link" title="打开使用说明">使用说明</button>
            <button class="hub-account" id="hub-account" style="gap:8px"><span class="avatar">本</span><span>本地用户</span></button>
          </div>
        </div>
        <div class="hub-main">
          <div class="hub-hero">
            <div><h1>Office 2019</h1><p>在浏览器里使用熟悉的 Word、Excel、PowerPoint、OneNote、Outlook、Access 和 Publisher。界面、功能区与操作习惯按 Office 2019 复刻；文档保存在本机服务端，不经过 Microsoft 云。</p></div>
            <div class="cta"><button class="btn primary" id="hub-new">${icon('new', 15)} 新建</button><button class="btn" id="hub-open">${icon('open', 15)} 打开</button></div>
          </div>
          <div class="tile-row" id="hub-tiles"></div>
          <div class="hub-grid">
            <div class="hub-card">
              <div class="hub-card-head"><h2>最近</h2><button class="link" id="hub-all">查看全部</button></div>
              <div class="recent-list" id="hub-recent"></div>
            </div>
            <div class="hub-card">
              <div class="hub-card-head"><h2>模板</h2><span class="muted" style="font-size:10.5px">从现成的版式开始</span></div>
              <div class="tpl-cards" id="hub-templates"></div>
            </div>
            <div class="hub-note">${icon('info', 16)}<div><b>关于这个版本：</b>这是 Office 2019 的独立网页复刻，与 Microsoft 无关联，不包含 Microsoft 的代码、素材或图标。没有 Microsoft 账户登录；文档只写入本机 <server-host> 的数据目录。生产与开发入口使用各自独立的数据。</div></div>
          </div>
        </div>
        <div class="hub-foot"><span>Office 2019 网页版 · 版本 ${esc(this.config.version || '2019.1.0')} · 构建 ${esc(this.config.build || 'local')}</span><span>保留所有权利 · <a href="https://docs.ai4everyone.top/projects/infra/" target="_blank" rel="noopener">infra 文档</a></span></div>
      </div>`;
    this.renderTiles();
    this.renderTemplates();
    qs('#hub-new', this.root).addEventListener('click', () => this.newDialog());
    qs('#hub-open', this.root).addEventListener('click', () => this.openDialog());
    qs('#hub-all', this.root).addEventListener('click', () => this.openDialog());
    qs('#hub-account', this.root).addEventListener('click', () => this.about());
    qs('#hub-docs-link', this.root).addEventListener('click', () => window.open('https://docs.ai4everyone.top/projects/infra/files/docs/external/domains/office2019.html', '_blank'));
    const search = qs('#hub-search', this.root);
    search.addEventListener('input', () => {
      clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => { this.filter = search.value.trim().toLowerCase(); this.renderRecent(); this.renderTemplates(); }, 120);
    });
  }

  renderTiles() {
    const wrap = qs('#hub-tiles', this.root);
    wrap.innerHTML = TILES.map(t => `
      <button class="app-tile" data-open="${t.kind}" aria-label="打开 ${t.name}">
        <span class="tile-icon ${t.cls}">${icon('empty', 1).replace('<svg', '<span style="display:none"></span><svg')}<span style="position:absolute;display:none"></span></span>
        <span class="tile-name">${t.name}</span>
        <span class="tile-sub">${t.sub}</span>
        <span class="tile-arrow">${icon('forward', 15)}</span>
      </button>`).join('');
    // 图标层：白色字母 + 简洁文档轮廓
    qsa('.app-tile', wrap).forEach((el, i) => {
      const t = TILES[i];
      const ico = qs('.tile-icon', el);
      ico.innerHTML = '<span style="position:absolute;color:#fff;font:700 25px/1 \'Segoe UI\',sans-serif;letter-spacing:-.5px">' + appLetter(t.kind) + '</span>' +
        '<svg width="30" height="30" viewBox="0 0 32 32" style="position:absolute;right:-4px;bottom:-4px;opacity:.28" aria-hidden="true"><path d="M8 5h11l6 6v16H8V5z" fill="#fff"/><path d="M19 5v6h6" fill="#fff" opacity=".7"/></svg>';
    });
    wrap.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-open]');
      if (!b) return;
      const kind = b.dataset.open;
      this.newFor(kind);
    });
  }

  renderTemplates() {
    const wrap = qs('#hub-templates', this.root);
    const items = [
      { kind: 'word', tpl: 'welcome', name: '欢迎使用 Word', sub: '格式与表格' },
      { kind: 'word', tpl: 'report', name: '阶段报告', sub: '标题层级' },
      { kind: 'excel', tpl: 'dashboard', name: '销售仪表板', sub: '公式与图表' },
      { kind: 'powerpoint', tpl: 'pitch', name: '产品介绍', sub: '4 张幻灯片' },
      { kind: 'onenote', tpl: 'project', name: '项目笔记', sub: '分区与页面' },
      { kind: 'outlook', tpl: 'inbox', name: '欢迎邮件', sub: '收件箱示例' },
    ].filter(i => !this.filter || (i.name + ' ' + i.sub + ' ' + i.kind).toLowerCase().includes(this.filter));
    wrap.innerHTML = items.map(i => {
      const app = APPS[i.kind];
      return '<button class="tpl-card" data-tpl-kind="' + i.kind + '" data-tpl="' + i.tpl + '">' +
        '<span class="tpl-thumb"><span class="paper" style="--accent:' + app.color + '"><span class="band"></span><i></i><i class="w80"></i><i class="w60"></i><i class="w80"></i><i class="w40"></i></span></span>' +
        '<span class="tpl-name">' + esc(i.name) + '<small>' + app.label + ' · ' + esc(i.sub) + '</small></span></button>';
    }).join('') || '<div class="empty-recent" style="grid-column:1/-1">没有匹配的模板。</div>';
    wrap.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-tpl]');
      if (!b) return;
      this.createAndOpen(b.dataset.tplKind, b.dataset.tpl);
    });
  }

  async load() {
    try {
      const res = await listDocuments();
      this.docs = res.documents || [];
    } catch (err) {
      this.docs = [];
    }
    this.renderRecent();
  }

  renderRecent() {
    const wrap = qs('#hub-recent', this.root);
    if (!wrap) return;
    let docs = this.docs.slice();
    if (this.filter) docs = docs.filter(d => (d.name + ' ' + d.kind).toLowerCase().includes(this.filter));
    if (!docs.length) {
      wrap.innerHTML = '<div class="empty-recent"><div class="big">' + icon('folder', 34) + '</div>' + (this.filter ? '没有匹配的文档。' : '还没有文档。<br>点击「新建」开始，或从右侧模板起步。') + '</div>';
      return;
    }
    wrap.innerHTML = docs.slice(0, 8).map(d => {
      const app = APPS[d.kind] || { label: d.kind, color: '#605e5c', letter: '?' };
      return '<div class="recent-item" data-doc="' + d.id + '" data-kind="' + d.kind + '">' +
        '<span class="file-ico" style="background:' + app.color + '">' + appLetter(d.kind) + '</span>' +
        '<span><span class="r-name">' + esc(d.name) + '</span><span class="r-meta">' + esc(app.label) + ' · ' + fmtDate(d.updated_at) + (d.demo ? ' · 示例' : '') + '</span></span>' +
        '<button class="r-more" title="更多">' + icon('options', 15) + '</button></div>';
    }).join('');
    wrap.addEventListener('click', (ev) => {
      const more = ev.target.closest('.r-more');
      const item = ev.target.closest('.recent-item');
      if (!item) return;
      if (more) { ev.stopPropagation(); this.docMenu(more, item.dataset.doc); return; }
      this.openDoc(item.dataset.doc, item.dataset.kind);
    });
  }

  docMenu(anchor, id) {
    const doc = this.docs.find(d => d.id === id);
    if (!doc) return;
    const items = [
      { label: '打开', icon: 'open', action: () => this.openDoc(id, doc.kind) },
      { label: '复制', icon: 'copy', action: async () => { await duplicateDocument(id); this.load(); } },
      { label: '重命名', icon: 'format', action: async () => {
        const name = window.prompt('文档名称', doc.name); if (!name) return;
        await updateDocument(id, { name }); this.load();
      } },
      { sep: true },
      { label: '删除', icon: 'trash', danger: true, action: async () => {
        if (!confirm('确定删除「' + doc.name + '」？此操作不可撤销。')) return;
        await deleteDocument(id); dropRecent(id); this.load();
      } }
    ];
    // 使用一个临时菜单（与 Shell 的菜单同形）
    qsa('.menu').forEach(m => m.remove());
    const menu = h('div', { class: 'menu' });
    for (const it of items) {
      if (it.sep) { menu.appendChild(h('div', { class: 'menu-sep' })); continue; }
      const b = h('button', { class: 'menu-item' + (it.danger ? ' danger' : '') }, h('span', { class: 'mi-ico', html: icon(it.icon, 15) }), h('span', {}, it.label));
      b.addEventListener('click', () => { menu.remove(); it.action(); });
      menu.appendChild(b);
    }
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.min(r.left - 140, innerWidth - 210) + 'px';
    menu.style.top = (r.bottom + 2) + 'px';
    setTimeout(() => {
      const close = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('mousedown', close); } };
      document.addEventListener('mousedown', close);
    }, 0);
  }

  async openDoc(id, kind) {
    if (!id || !kind) return;
    touchRecent({ id, kind, name: (this.docs.find(d => d.id === id) || {}).name || '' });
    location.hash = '#/' + kind + '/' + id;
  }

  newFor(kind) {
    const app = APPS[kind];
    if (!app) return;
    this.createAndOpen(kind, app.templates[0].id);
  }

  async createAndOpen(kind, tplId) {
    const app = APPS[kind];
    if (!app) return;
    const tpl = app.templates.find(t => t.id === tplId) || app.templates[0];
    const payload = app.createPayload(tpl.id);
    const name = tpl.id === 'blank' ? (kind === 'word' ? '文档1' : kind === 'excel' ? '工作簿1' : kind === 'powerpoint' ? '演示文稿1' : tpl.name) : tpl.name;
    try {
      const res = await createDocument(kind, name, payload);
      touchRecent(res.document);
      location.hash = '#/' + kind + '/' + res.document.id;
    } catch (err) {
      alert('新建失败：' + err.message);
    }
  }

  openDialog() {
    const mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.innerHTML = '<div class="dialog wide"><div class="dialog-head">打开文档<button class="x">' + icon('close', 12) + '</button></div>' +
      '<div class="dialog-body"><div class="bs-recent">' + (this.docs.length ? this.docs.map(d => {
        const app = APPS[d.kind] || { label: d.kind, color: '#605e5c' };
        return '<div class="row" data-open-id="' + d.id + '" data-kind="' + d.kind + '" style="display:grid;grid-template-columns:34px minmax(0,1fr) 150px 110px;gap:10px;align-items:center;padding:9px 12px;border-bottom:1px solid #f3f2f1;cursor:pointer">' +
          '<span style="width:28px;height:28px;border-radius:4px;display:flex;align-items:center;justify-content:center;color:#fff;background:' + app.color + '">' + appLetter(d.kind) + '</span>' +
          '<span style="font-size:12.5px">' + esc(d.name) + '</span><span class="muted">' + esc(app.label) + '</span><span class="muted">' + timeAgo(d.updated_at) + '</span></div>';
      }).join('') : '<div class="empty-recent">没有文档。</div>') + '</div></div>' +
      '<div class="dialog-foot"><span class="left"><button class="btn" id="open-import">从本机导入…</button></span><button class="btn" id="open-cancel">取消</button></div></div>';
    document.body.appendChild(mask);
    mask.querySelector('.x').onclick = () => mask.remove();
    mask.querySelector('#open-cancel').onclick = () => mask.remove();
    mask.addEventListener('click', (ev) => { if (ev.target === mask) mask.remove(); });
    mask.querySelectorAll('[data-open-id]').forEach(row => row.onclick = () => { const id = row.dataset.openId; const kind = row.dataset.kind; mask.remove(); this.openDoc(id, kind); });
    mask.querySelector('#open-import').onclick = () => { mask.remove(); this.importDialog(); };
  }

  importDialog() {
    const mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.innerHTML = '<div class="dialog"><div class="dialog-head">从本机导入<button class="x">' + icon('close', 12) + '</button></div>' +
      '<div class="dialog-body"><p>选择应用，然后挑选文件。支持 DOCX / XLSX / PPTX 导入；Word 也支持 HTML / 纯文本，Excel 也支持 CSV。</p>' +
      '<div class="field"><label>应用</label><div class="grow"><select class="office-input" id="imp-kind" style="width:160px"><option value="word">Word</option><option value="excel">Excel</option><option value="powerpoint">PowerPoint</option></select></div></div>' +
      '<div class="field"><label>文件</label><div class="grow"><input type="file" id="imp-file" accept=".docx,.html,.htm,.txt,.csv,.xlsx,.pptx"></div></div></div>' +
      '<div class="dialog-foot"><button class="btn" id="imp-cancel">取消</button><button class="btn primary" id="imp-ok">导入</button></div></div>';
    document.body.appendChild(mask);
    mask.querySelector('.x').onclick = () => mask.remove();
    mask.querySelector('#imp-cancel').onclick = () => mask.remove();
    mask.querySelector('#imp-ok').onclick = async () => {
      const file = mask.querySelector('#imp-file').files[0];
      if (!file) return;
      const kind = mask.querySelector('#imp-kind').value;
      let payload; let name = file.name.replace(/\.[^.]+$/, '');
      if (/\.(docx|xlsx|pptx)$/i.test(file.name)) {
        try {
          const imported = await importDocument(kind, file);
          payload = imported.payload; name = imported.name || name;
        } catch (err) { alert('导入失败：' + err.message); return; }
      } else {
        const text = await file.text();
        if (kind === 'excel') {
          payload = APPS.excel.importCsv(text, file.name);
        } else {
          const doc = new DOMParser().parseFromString(text, 'text/html');
          const html = /.html?$/i.test(file.name) ? doc.body.innerHTML : text.split(/\n{2,}/).map(p => '<p>' + esc(p).replace(/\n/g, '<br>') + '</p>').join('');
          payload = APPS.word.createPayload('blank');
          payload.pages = [{ body: html, header: '', footer: '' }];
        }
      }
      const res = await createDocument(kind, name, payload);
      mask.remove(); touchRecent(res.document); location.hash = '#/' + kind + '/' + res.document.id;
    };
  }

  newDialog() {
    const mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.innerHTML = '<div class="dialog wide"><div class="dialog-head">新建<button class="x">' + icon('close', 12) + '</button></div>' +
      '<div class="dialog-body"><div class="tile-row" style="grid-template-columns:repeat(auto-fit,minmax(120px,1fr));margin-bottom:20px">' +
      TILES.map(t => '<button class="app-tile" data-new-kind="' + t.kind + '" style="min-height:100px;padding:13px"><span class="tile-icon ' + t.cls + '" style="width:38px;height:38px"><span style="color:#fff;font:700 20px/1 \'Segoe UI\',sans-serif">' + appLetter(t.kind) + '</span></span><span class="tile-name" style="font-size:12px">' + t.name + '</span></button>').join('') +
      '</div><div id="new-tpl-area"></div></div><div class="dialog-foot"><button class="btn" id="new-cancel">取消</button></div></div>';
    document.body.appendChild(mask);
    const close = () => mask.remove();
    mask.querySelector('.x').onclick = close;
    mask.querySelector('#new-cancel').onclick = close;
    mask.addEventListener('click', (ev) => { if (ev.target === mask) close(); });
    const area = mask.querySelector('#new-tpl-area');
    const show = (kind) => {
      const app = APPS[kind];
      area.innerHTML = '<h3 style="margin:0 0 10px">' + app.label + ' 模板</h3><div class="bs-tpl-grid" style="grid-template-columns:repeat(auto-fill,minmax(140px,1fr))">' +
        app.templates.map(t => '<button class="bs-tpl" data-pick-kind="' + kind + '" data-pick-tpl="' + t.id + '"><span class="thumb" style="height:90px"><span class="paper" style="width:48px;height:64px;padding:7px 6px"><span class="band" style="height:8px;margin:-7px -6px 7px;background:' + app.color + '"></span><i></i><i class="w80"></i><i class="w60"></i></span></span><span class="nm">' + esc(t.name) + '<small>' + esc(t.desc) + '</small></span></button>').join('') + '</div>';
      area.querySelectorAll('[data-pick-tpl]').forEach(b => b.onclick = () => { close(); this.createAndOpen(b.dataset.pickKind, b.dataset.pickTpl); });
    };
    mask.querySelectorAll('[data-new-kind]').forEach(b => b.onclick = () => show(b.dataset.newKind));
    show('word');
  }

  about() {
    const mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.innerHTML = '<div class="dialog"><div class="dialog-head">关于 Office 2019 网页版<button class="x">' + icon('close', 12) + '</button></div>' +
      '<div class="dialog-body"><div style="text-align:center;margin-bottom:12px"><div style="font-size:24px;font-weight:600">Office 2019</div><div class="muted">网页版 · 独立复刻</div></div>' +
      '<p>本应用在浏览器中重新实现了 Word、Excel、PowerPoint、OneNote、Outlook、Access 与 Publisher 的界面和核心编辑体验。与 Microsoft 无关联，不包含 Microsoft 的代码、素材或图标。</p>' +
      '<p class="muted">版本 ' + esc(this.config.version || '2019.1.0') + ' · 构建 ' + esc(this.config.build || 'local') + ' · ' + esc(this.config.edition || 'local') + ' 通道</p></div>' +
      '<div class="dialog-foot"><button class="btn primary">确定</button></div></div>';
    document.body.appendChild(mask);
    const close = () => mask.remove();
    mask.querySelector('.x').onclick = close; mask.querySelector('.btn').onclick = close;
    mask.addEventListener('click', (ev) => { if (ev.target === mask) close(); });
  }
}
