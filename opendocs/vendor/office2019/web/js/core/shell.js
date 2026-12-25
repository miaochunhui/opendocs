/* Office 2019 应用外壳：标题栏 / 功能区 / 后台视图 / 状态栏 / 对话框 / 菜单 */
import { h, qs, qsa, on, delegate, esc, timeAgo, fmtDate } from './dom.js';
import { icon, appLetter, appName } from './icons.js';

const CMD_LABELS = {
  'bold': '加粗', 'italic': '斜体', 'underline': '下划线', 'strike': '删除线',
  'subscript': '下标', 'superscript': '上标', 'font-color': '字体颜色', 'highlight': '突出显示',
  'font-family': '字体', 'font-size': '字号', 'style': '样式', 'align-left': '左对齐',
  'align-center': '居中', 'align-right': '右对齐', 'align-justify': '两端对齐', 'wrap': '自动换行',
  'merge': '合并单元格', 'unmerge': '取消合并', 'freeze': '冻结窗格', 'filter': '筛选',
  'save': '保存', 'undo': '撤销', 'redo': '重做', 'open': '打开', 'print': '打印',
  'zoom-in': '放大', 'zoom-out': '缩小', 'zoom-reset': '重置缩放', 'help': '帮助',
};

export const big = (cmd, ico, label, extra = {}) => ({ type: 'big', cmd, icon: ico, label, ...extra });
export const small = (cmd, ico, label, extra = {}) => ({ type: 'small', cmd, icon: ico, label, ...extra });
export const col = (...rows) => ({ type: 'col', rows });
export const combo = (cmd, value, options, width = 'mid', extra = {}) => ({ type: 'combo', cmd, value, options, width, ...extra });
export const color = (cmd, label, value, extra = {}) => ({ type: 'color', cmd, label, value, ...extra });
export const sepItem = () => ({ type: 'sep' });

const BS_NAV = [
  ['home', '主页', 'home'], ['new', '新建', 'new'], ['open', '打开', 'open'], ['info', '信息', 'info'],
  ['save', '保存', 'save'], ['saveas', '另存为', 'save'], ['print', '打印', 'print'], ['share', '共享', 'share'],
  ['export', '导出', 'export'], ['close', '关闭', 'close'], ['sep', '', ''], ['account', '账户', 'account'], ['options', '选项', 'options']
];

export class Shell {
  constructor(opts) {
    this.kind = opts.kind;
    this.appLabel = opts.appLabel || appName(opts.kind);
    this.docName = opts.docName || ('文档1');
    this.tabs = opts.tabs || [];
    this.activeTab = opts.activeTab || (this.tabs[0] && this.tabs[0].id) || 'home';
    this.onCommand = opts.onCommand || (() => {});
    this.onSave = opts.onSave || (() => {});
    this.onClose = opts.onClose || (() => {});
    this.onZoom = opts.onZoom || (() => {});
    this.app = opts.app;
    this.statusLeftHtml = opts.statusLeft || '';
    this.zoom = 100;
    this.saveState = 'saved';
    this.ribbonCollapsed = false;
    this.bsOpen = false;
    this.bsPage = 'home';
    this.dialogStack = [];
  }

  mount(root) {
    document.body.dataset.app = this.kind;
    this.root = root;
    root.innerHTML = '';
    this.el = h('div', { class: 'o-app', dataset: { app: this.kind } });
    this.el.appendChild(this.buildTitlebar());
    this.el.appendChild(this.buildTabstrip());
    this.el.appendChild(this.buildRibbon());
    this.workspace = h('div', { class: 'workspace' });
    this.el.appendChild(this.workspace);
    this.el.appendChild(this.buildStatusbar());
    root.appendChild(this.el);
    this.bindGlobal();
    this.renderRibbon();
    this.setStatusLeft(this.statusLeftHtml);
    return this.workspace;
  }

  buildTitlebar() {
    const qat = h('div', { class: 'qat' },
      h('button', { class: 'qat-btn', title: '保存 (Ctrl+S)', 'data-cmd': 'save', html: icon('save', 15) }),
      h('span', { class: 'qat-sep' }),
      h('button', { class: 'qat-btn', title: '撤销 (Ctrl+Z)', 'data-cmd': 'undo', html: icon('undo', 15) }),
      h('button', { class: 'qat-btn', title: '重做 (Ctrl+Y)', 'data-cmd': 'redo', html: icon('redo', 15) }),
      h('span', { class: 'qat-sep' }),
      h('button', { class: 'qat-btn', title: '打开 (Ctrl+O)', 'data-cmd': 'open', html: icon('open', 15) }),
      h('button', { class: 'qat-btn', title: '快速打印', 'data-cmd': 'quick-print', html: icon('print', 15) })
    );
    const title = h('h1', { class: 'doc-title' },
      h('span', { class: 'app-badge', style: 'display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:2px;background:rgba(255,255,255,.2);font:700 10px/1 "Segoe UI",sans-serif' }, appLetter(this.kind)),
      h('span', { class: 'doc-name' }, this.docName + ' - ' + this.appLabel),
      h('span', { class: 'saved-dot', title: '已保存' })
    );
    this.titleEl = title.querySelector('.doc-name');
    this.dotEl = title.querySelector('.saved-dot');
    const right = h('div', { class: 'tb-right' },
      h('button', { class: 'tb-user', title: '账户', 'data-cmd': 'account' },
        h('span', { class: 'avatar' }, '本'),
        h('span', {}, '本地用户')
      ),
      h('button', { class: 'qat-btn', title: '搜索 (Alt+Q)', 'data-cmd': 'tellme', html: icon('search', 15) }),
      h('div', { class: 'win-btns' },
        h('button', { class: 'win-btn', title: '最小化', 'data-cmd': 'minimize', html: icon('minimize', 10) }),
        h('button', { class: 'win-btn', title: '最大化', 'data-cmd': 'maximize', html: icon('maximize', 10) }),
        h('button', { class: 'win-btn close', title: '关闭', 'data-cmd': 'close', html: icon('close', 10) })
      )
    );
    return h('div', { class: 'titlebar' }, qat, title, right);
  }

  buildTabstrip() {
    this.fileBtn = h('button', { class: 'file-tab', 'data-bs': 'home' }, '文件');
    this.tabButtons = h('nav', { class: 'tabs' });
    this.tabstrip = h('div', { class: 'tabstrip' },
      this.fileBtn,
      this.tabButtons,
      h('button', { class: 'tellme', 'data-cmd': 'tellme', html: icon('lightbulb', 14) + '<span>告诉我们您想做什么</span>' }),
      h('button', { class: 'ribbon-toggle', title: '折叠功能区 (Ctrl+F1)', 'data-cmd': 'toggle-ribbon', html: icon('minimize', 13) })
    );
    this.renderTabs();
    return this.tabstrip;
  }

  renderTabs() {
    this.tabButtons.innerHTML = '';
    for (const tab of this.tabs) {
      const btn = h('button', { class: 'tab' + (tab.id === this.activeTab ? ' active' : ''), dataset: { tab: tab.id } }, tab.label);
      btn.addEventListener('click', () => this.selectTab(tab.id));
      this.tabButtons.appendChild(btn);
    }
  }

  buildRibbon() {
    this.ribbon = h('div', { class: 'ribbon' });
    return this.ribbon;
  }

  renderRibbon() {
    if (!this.ribbon) return;
    this.ribbon.innerHTML = '';
    const tab = this.tabs.find(t => t.id === this.activeTab) || this.tabs[0];
    if (!tab) return;
    const panel = h('div', { class: 'ribbon-panel' });
    for (const group of tab.groups || []) {
      panel.appendChild(this.buildGroup(group));
    }
    this.ribbon.appendChild(panel);
    this.ribbon.querySelectorAll('button[data-cmd]').forEach((b) => {
      if (b.textContent.trim()) return;
      const label = b.getAttribute('title') || CMD_LABELS[b.dataset.cmd] || b.dataset.cmd.replace(/-/g, ' ');
      if (!b.getAttribute('aria-label')) b.setAttribute('aria-label', label);
      if (!b.getAttribute('title')) b.setAttribute('title', label);
    });
    this.ribbon.querySelectorAll('select[data-cmd]').forEach((s) => {
      if (!s.getAttribute('aria-label')) s.setAttribute('aria-label', s.getAttribute('title') || CMD_LABELS[s.dataset.cmd] || s.dataset.cmd);
    });
    this.updateRibbonState(this.app && this.app.ribbonState ? this.app.ribbonState() : {});
  }

  buildGroup(group) {
    const g = h('div', { class: 'ribbon-group' });
    const items = h('div', { class: 'ribbon-items' });
    for (const item of group.items || []) {
      if (item.type === 'sep') { items.appendChild(h('div', { class: 'rsep' })); continue; }
      if (item.type === 'big') items.appendChild(this.buildBig(item));
      else if (item.type === 'small') items.appendChild(this.buildSmall(item));
      else if (item.type === 'col') items.appendChild(this.buildCol(item));
      else if (item.type === 'combo') items.appendChild(this.buildCombo(item));
      else if (item.type === 'color') items.appendChild(this.buildColor(item));
    }
    g.appendChild(items);
    if (group.label) g.appendChild(h('div', { class: 'rgroup-label' }, group.label));
    return g;
  }

  buildBig(item) {
    const b = h('button', { class: 'rbig' + (item.active ? ' on' : ''), title: item.tip || item.label, 'data-cmd': item.cmd, 'data-arg': item.arg || '' },
      h('span', { class: 'ico', html: icon(item.icon || 'empty', 30) }),
      h('span', { class: 'lbl' }, item.label),
      item.dropdown ? h('span', { class: 'caret' }) : null
    );
    if (item.menu) b.dataset.menu = '1';
    return b;
  }

  buildSmall(item) {
    const b = h('button', { class: 'rsmall' + (item.active ? ' on' : ''), title: item.tip || item.label, 'data-cmd': item.cmd, 'data-arg': item.arg || '' },
      h('span', { class: 'ico', html: icon(item.icon || 'empty', 16) }),
      item.label ? h('span', {}, item.label) : null
    );
    if (item.menu) b.dataset.menu = '1';
    return b;
  }

  buildCol(item) {
    const c = h('div', { class: 'rcol' });
    for (const row of item.rows || []) {
      const r = h('div', { class: 'rrow' });
      for (const it of row) {
        if (!it) continue;
        if (it.type === 'combo') r.appendChild(this.buildCombo(it));
        else if (it.type === 'color') r.appendChild(this.buildColor(it));
        else r.appendChild(this.buildSmall(it));
      }
      c.appendChild(r);
    }
    return c;
  }

  buildCombo(item) {
    const sel = h('select', { class: 'rcombo ' + (item.width || 'mid'), title: item.tip || item.label || '', 'data-cmd': item.cmd });
    for (const opt of item.options || []) {
      if (typeof opt === 'object') {
        const o = h('option', { value: opt.value }, opt.label);
        if (String(opt.value) === String(item.value)) o.selected = true;
        sel.appendChild(o);
      } else {
        const o = h('option', { value: opt }, String(opt));
        if (String(opt) === String(item.value)) o.selected = true;
        sel.appendChild(o);
      }
    }
    sel.addEventListener('change', () => this.runCommand(item.cmd, sel.value, sel));
    return sel;
  }

  buildColor(item) {
    const b = h('button', { class: 'rsmall', title: item.tip || item.label, 'data-cmd': item.cmd, 'data-arg': item.value || '', 'data-color': item.value || '' },
      h('span', { class: 'ico', html: icon(item.icon || 'fontcolor', 16) }),
      item.label ? h('span', {}, item.label) : null,
      h('span', { class: 'swatch', style: 'width:12px;height:12px;border-radius:1px;border:1px solid #8a8886;background:' + (item.value || '#000') })
    );
    return b;
  }

  selectTab(id) {
    this.activeTab = id;
    this.renderTabs();
    this.renderRibbon();
    if (this.app && this.app.onTab) this.app.onTab(id);
  }

  runCommand(cmd, arg, el) {
    if (!cmd) return;
    if (cmd === 'save') return this.onSave(false);
    if (cmd === 'open') return this.openBackstage('open');
    if (cmd === 'close') return this.onClose();
    if (cmd === 'account') return this.openBackstage('account');
    if (cmd === 'tellme') return this.tellme();
    if (cmd === 'toggle-ribbon') return this.toggleRibbon();
    if (cmd === 'maximize') return this.toggleFullscreen();
    if (cmd === 'minimize') return this.toast('网页版没有窗口最小化；可以按 F11 全屏。');
    if (cmd === 'quick-print') return this.onCommand('print', null, el);
    return this.onCommand(cmd, arg, el);
  }

  bindGlobal() {
    delegate(this.el, 'click', '[data-cmd]', (ev, el) => {
      ev.preventDefault();
      this.runCommand(el.dataset.cmd, el.dataset.arg || null, el);
    });
    delegate(this.el, 'click', '[data-bs]', (ev, el) => {
      ev.preventDefault();
      this.openBackstage(el.dataset.bs || 'home');
    });
    this._key = (ev) => {
      if (ev.key === 'Escape') {
        if (this.dialogStack.length) { this.closeTopDialog(); return; }
        if (this.bsOpen) { this.closeBackstage(); return; }
      }
      if (ev.key === 'F1') { ev.preventDefault(); this.help(); }
    };
    document.addEventListener('keydown', this._key);
  }

  destroy() {
    document.removeEventListener('keydown', this._key);
    if (this._outside) this._outside();
    qsa('.menu').forEach(m => m.remove());
  }

  setDocName(name) {
    this.docName = name;
    if (this.titleEl) this.titleEl.textContent = name + ' - ' + this.appLabel;
  }
  setSaveState(state, text) {
    this.saveState = state;
    if (!this.dotEl) return;
    this.dotEl.className = 'saved-dot' + (state === 'saving' ? ' saving' : state === 'error' ? ' error' : '');
    this.dotEl.title = text || (state === 'saving' ? '正在保存…' : state === 'error' ? '保存失败' : '已保存');
  }
  setStatusLeft(html) {
    this.statusLeftHtml = html;
    if (!this.statusLeftEl) return;
    if (html instanceof Node) { this.statusLeftEl.innerHTML = ''; this.statusLeftEl.appendChild(html); }
    else this.statusLeftEl.innerHTML = html || '';
  }
  buildStatusbar() {
    this.statusLeftEl = h('div', { class: 'status-left', style: 'display:flex;align-items:center;gap:4px' });
    const views = h('div', { class: 'view-btns' },
      h('button', { class: 'view-btn on', title: '页面视图', 'data-cmd': 'view-page', html: icon('pageview', 15) }),
      h('button', { class: 'view-btn', title: '阅读视图', 'data-cmd': 'view-read', html: icon('readmode', 15) }),
      h('button', { class: 'view-btn', title: 'Web 版式', 'data-cmd': 'view-web', html: icon('webview', 15) })
    );
    this.zoomLabel = h('span', { class: 'zoom-label' }, '100%');
    this.zoomSlider = h('input', { class: 'zoom-slider', type: 'range', min: '50', max: '200', step: '5', value: '100', title: '缩放', 'aria-label': '缩放' });
    this.zoomSlider.addEventListener('input', () => this.setZoom(Number(this.zoomSlider.value)));
    const right = h('div', { class: 'st-right' },
      views,
      h('button', { class: 'icon-btn', title: '缩小', style: 'width:22px;height:20px', 'data-cmd': 'zoom-out', html: icon('zoomout', 14) }),
      h('div', { class: 'zoom-wrap' }, this.zoomSlider, this.zoomLabel),
      h('button', { class: 'icon-btn', title: '放大', style: 'width:22px;height:20px', 'data-cmd': 'zoom-in', html: icon('zoomin', 14) }),
      h('button', { class: 'icon-btn', title: '100%', style: 'width:34px;height:20px;font-size:9px', 'data-cmd': 'zoom-reset' }, '100%'),
      h('span', { class: 'st-sep' }),
      h('button', { class: 'icon-btn', title: '帮助 (F1)', style: 'width:22px;height:20px', 'data-cmd': 'help', html: icon('help', 14) })
    );
    this.statusRightEl = right;
    return h('div', { class: 'statusbar' }, this.statusLeftEl, h('div', { class: 'spacer' }), right);
  }
  setStatusRight(html) {
    if (!this.statusRightEl) return;
    if (html instanceof Node) { this.statusRightEl.innerHTML = ''; this.statusRightEl.appendChild(html); }
    else this.statusRightEl.innerHTML = html;
  }
  setZoom(value, silent = false) {
    this.zoom = Math.max(50, Math.min(200, Number(value) || 100));
    if (this.zoomSlider) this.zoomSlider.value = String(this.zoom);
    if (this.zoomLabel) this.zoomLabel.textContent = this.zoom + '%';
    if (!silent) this.onZoom(this.zoom);
  }
  updateRibbonState(state) {
    if (!this.ribbon) return;
    for (const [cmd, active] of Object.entries(state || {})) {
      qsa('[data-cmd="' + cmd + '"]', this.ribbon).forEach(el => el.classList.toggle('on', !!active));
    }
  }
  toggleRibbon() {
    this.ribbonCollapsed = !this.ribbonCollapsed;
    this.ribbon.classList.toggle('collapsed', this.ribbonCollapsed);
  }
  toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
  }

  /* ---------------- 后台视图 ---------------- */
  openBackstage(page = 'home') {
    if (!this.app) return;
    this.bsOpen = true;
    this.bsPage = page;
    this.fileBtn.classList.add('open');
    if (this.backstageEl) this.backstageEl.remove();
    const nav = h('div', { class: 'bs-nav' });
    const bottom = h('div', { class: 'bs-nav-bottom' });
    for (const [id, label, ico] of BS_NAV) {
      if (id === 'sep') { (label ? nav : bottom).appendChild(h('div', { class: 'bs-nav-sep' })); continue; }
      const target = (id === 'account' || id === 'options') ? bottom : nav;
      target.appendChild(h('button', { class: 'bs-nav-item' + (id === page ? ' on' : ''), dataset: { page: id } },
        h('span', { html: icon(ico, 17) }), label));
    }
    const left = h('div', { class: 'bs-left' },
      h('button', { class: 'bs-back', 'data-close-bs': '1' },
        h('span', { class: 'circle', html: icon('back', 14) }), '返回'),
      nav, bottom
    );
    const main = h('div', { class: 'bs-main' });
    const close = h('div', { class: 'bs-close' },
      h('button', { class: 'icon-btn', title: '关闭', 'data-close-bs': '1', html: icon('close', 16) }));
    this.backstageEl = h('div', { class: 'backstage' }, left, main, close);
    this.el.appendChild(this.backstageEl);
    this.renderBackstage(page, main);
    delegate(this.backstageEl, 'click', '[data-page]', (ev, el) => {
      const id = el.dataset.page;
      if (['save', 'saveas', 'print', 'close', 'export'].includes(id)) {
        this.doBackstageAction(id);
        return;
      }
      this.bsPage = id;
      qsa('.bs-nav-item', this.backstageEl).forEach(x => x.classList.toggle('on', x.dataset.page === id));
      this.renderBackstage(id, main);
    });
    delegate(this.backstageEl, 'click', '[data-close-bs]', (ev) => { ev.preventDefault(); this.closeBackstage(); });
    delegate(this.backstageEl, 'click', '[data-bs-action]', (ev, el) => {
      ev.preventDefault();
      const action = el.dataset.bsAction;
      if (action === 'new-template') this.app.newFromTemplate(el.dataset.template);
      else if (action === 'open-doc') this.app.openDoc(el.dataset.doc);
      else if (action === 'print') this.app.print();
      else if (action === 'save-as') this.app.saveAs();
      else if (action === 'export') this.app.exportAs(el.dataset.export);
      else if (action === 'share') this.app.share();
      else if (action === 'theme') this.app.setTheme && this.app.setTheme(el.dataset.theme);
      else if (action === 'option-toggle') this.app.setOption && this.app.setOption(el.dataset.option, el.checked);
      else if (action === 'close-doc') this.app.close();
      else if (action === 'clear-local') this.app.clearLocal && this.app.clearLocal();
      else if (action === 'about') this.about();
      else if (action === 'history') this.historyDialog();
    });
  }

  doBackstageAction(id) {
    if (id === 'save') { this.closeBackstage(); this.app.save(); }
    else if (id === 'saveas') this.app.saveAs();
    else if (id === 'print') this.app.print();
    else if (id === 'close') this.app.close();
    else if (id === 'export') { this.bsPage = 'export'; this.renderBackstage('export', qs('.bs-main', this.backstageEl)); }
  }

  closeBackstage() {
    this.bsOpen = false;
    this.fileBtn.classList.remove('open');
    if (this.backstageEl) { this.backstageEl.remove(); this.backstageEl = null; }
  }

  renderBackstage(page, main) {
    main.innerHTML = '';
    const app = this.app;
    try {
      if (page === 'home') main.innerHTML = this.bsHome();
      else if (page === 'new') main.innerHTML = this.bsNew();
      else if (page === 'open') main.innerHTML = this.bsOpenDocs();
      else if (page === 'info') main.innerHTML = this.bsInfo();
      else if (page === 'print') main.innerHTML = this.bsPrint();
      else if (page === 'share') main.innerHTML = this.bsShare();
      else if (page === 'export') main.innerHTML = this.bsExport();
      else if (page === 'account') main.innerHTML = this.bsAccount();
      else if (page === 'options') main.innerHTML = this.bsOptions();
    } catch (err) {
      main.innerHTML = '<h1>无法显示此页</h1><p class="muted">' + esc(err.message) + '</p>';
    }
    if (app && app.afterBackstage) app.afterBackstage(page, main);
  }

  bsTitle(text) { return '<h1>' + esc(text) + '</h1>'; }

  recentHtml(limit = 7) {
    const list = (this.app && this.app.recentDocs) || [];
    if (!list.length) return '<div class="empty-recent"><div class="big">' + icon('folder', 34) + '</div>还没有最近使用的文档。<br>从「新建」开始，或打开一个模板。</div>';
    return '<div class="bs-recent">' + list.slice(0, limit).map(d =>
      '<div class="row" data-bs-action="open-doc" data-doc="' + d.id + '">' +
      '<span class="file-ico" style="width:30px;height:30px;border-radius:4px;display:flex;align-items:center;justify-content:center;color:#fff;background:' + this.kindColor(d.kind) + '">' + appLetter(d.kind) + '</span>' +
      '<span class="nm">' + esc(d.name) + '</span>' +
      '<span class="meta">' + esc(appName(d.kind)) + ' · ' + fmtDate(d.updated_at) + '</span>' +
      '<span class="meta">' + timeAgo(d.updated_at) + '</span></div>').join('') + '</div>';
  }

  kindColor(kind) {
    return ({ word: '#2b579a', excel: '#217346', powerpoint: '#b7472a', onenote: '#7719aa', outlook: '#0f6cbd' })[kind] || '#605e5c';
  }

  bsHome() {
    const app = this.app;
    const recent = this.recentHtml(6);
    const tpl = (app.templates || []).slice(0, 6).map(t =>
      '<button class="bs-tpl" data-bs-action="new-template" data-template="' + t.id + '">' +
      '<span class="thumb"><span class="paper"><span class="band"></span><i></i><i class="w80"></i><i class="w60"></i><i class="w80"></i><i class="w40"></i></span></span>' +
      '<span class="nm">' + esc(t.name) + '<small>' + esc(t.desc || '') + '</small></span></button>').join('');
    return '<div class="bs-close"></div>' + this.bsTitle('主页') +
      '<h2 style="margin-top:0">新建</h2><div class="bs-tpl-grid">' + tpl + '</div>' +
      '<div class="bs-section"><h2>最近</h2>' + recent + '</div>';
  }

  bsNew() {
    const tpl = (this.app.templates || []).map(t =>
      '<button class="bs-tpl" data-bs-action="new-template" data-template="' + t.id + '">' +
      '<span class="thumb"><span class="paper"><span class="band"></span><i></i><i class="w80"></i><i class="w60"></i><i class="w80"></i></span></span>' +
      '<span class="nm">' + esc(t.name) + '<small>' + esc(t.desc || '') + '</small></span></button>').join('');
    return this.bsTitle('新建') + '<div class="bs-tpl-grid">' + tpl + '</div>';
  }

  bsOpenDocs() {
    return this.bsTitle('打开') +
      '<p class="muted" style="margin-top:-8px">从服务器上的文档库打开；也可以从本机导入文件。</p>' +
      '<div style="display:flex;gap:8px;margin:0 0 18px"><button class="btn primary" data-bs-action="open-doc" data-doc="">浏览本机文件…</button>' +
      '<button class="btn" data-bs-action="open-doc" data-doc="__recent__">最近使用的文档</button></div>' +
      this.recentHtml(20);
  }

  bsInfo() {
    const info = (this.app.info && this.app.info()) || [];
    return this.bsTitle('信息') +
      '<div class="bs-info-grid"><div><h2 style="margin-top:0">' + esc(this.docName) + '</h2>' +
      '<div class="bs-info-list">' + info.map(([k, v]) => '<div><b>' + esc(k) + '</b>' + v + '</div>').join('') + '</div></div>' +
      '<div><div class="bs-card"><h4>保护文档</h4><p>此网页版把文档保存在本机服务端，不连接 Microsoft 365；没有账号体系。</p><p style="margin-top:10px"><button class="btn" data-bs-action="history">版本历史</button></p></div>' +
      '<div class="bs-card"><h4>检查问题</h4><p>使用「审阅 → 拼写检查」检查文本；Excel 会在编辑时检查公式语法。</p></div></div></div>';
  }

  async historyDialog() {
    const m = location.hash.match(/^#\/[^/]+\/([a-f0-9]{32})/);
    if (!m) { this.toast('先打开文档，再查看版本历史', 'warn'); return; }
    const id = m[1];
    let revisions = [];
    try {
      const res = await fetch('/office-api/documents/' + id + '/history', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      revisions = (await res.json()).revisions || [];
    } catch (err) { this.toast('读取版本失败：' + err.message, 'error'); return; }
    const body = h('div', {});
    const render = () => {
      body.innerHTML = revisions.length ? revisions.map((r, i) => '<div class="bs-recent"><div class="row" style="padding:8px 0;border-bottom:1px solid #edebe9;display:flex;align-items:center;gap:10px"><span style="flex:1"><b>' + esc(fmtDate(r.at)) + '</b><span class="muted" style="margin-left:8px">' + Math.max(1, Math.round((r.size || 0) / 1024)) + ' KB</span></span><button class="btn btn-sm" data-restore="' + i + '">恢复此版本</button></div></div>').join('') : '<p class="muted">还没有历史版本；每次保存会保留上一版，最多 20 个。</p>';
      body.querySelectorAll('[data-restore]').forEach(b => b.onclick = async () => {
        const rev = revisions[Number(b.dataset.restore)];
        if (!confirm('恢复 ' + fmtDate(rev.at) + ' 的版本？当前内容会先保存为历史版本。')) return;
        try {
          const res = await fetch('/office-api/documents/' + id + '/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: rev.version }) });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          location.reload();
        } catch (err) { this.toast('恢复失败：' + err.message, 'error'); }
      });
    };
    render();
    const ctrl = this.dialog({ title: '版本历史', wide: true, body, footer: [{ label: '关闭' }] });
    ctrl.body.dataset.history = '1';
  }

  bsPrint() {
    return this.bsTitle('打印') +
      '<div class="bs-printing"><div><p style="margin-top:0">打印预览</p><div class="print-preview"><div class="paper">' + ((this.app.printPreview && this.app.printPreview()) || '<p>打印预览不可用。</p>') + '</div></div></div>' +
      '<div><p><b>打印机</b><br><span class="muted">浏览器打印（另存为 PDF）</span></p>' +
      '<div class="bs-card"><h4>提示</h4><p>点击下方「打印」会调用浏览器打印对话框；选择「另存为 PDF」即可导出 PDF。</p></div>' +
      '<button class="btn primary" data-bs-action="print">打印</button></div></div>';
  }

  bsShare() {
    return this.bsTitle('共享') +
      '<p class="muted">此应用没有云端账户；把当前地址发给同事即可打开同一个文档库。</p>' +
      '<div class="bs-card"><h4>共享此文档</h4><p>复制浏览器地址栏的链接。链接只会打开文档列表；具体文档仍在本机服务端。</p>' +
      '<p style="margin-top:10px"><button class="btn" data-bs-action="share">复制当前链接</button></p></div>' +
      '<div class="bs-card"><h4>导出副本</h4><p>需要发送文件时，使用「文件 → 导出」下载 HTML / CSV / SVG 等格式。</p></div>';
  }

  bsExport() {
    const ex = typeof this.app.exports === 'function' ? this.app.exports() : (this.app.exports || [{ id: 'html', name: 'HTML', desc: '保留格式的网页文件' }]);
    return this.bsTitle('导出') +
      '<p class="muted" style="margin-top:-8px">选择一种格式下载到本机。</p>' +
      '<div class="bs-tpl-grid" style="grid-template-columns:repeat(auto-fill,minmax(210px,1fr))">' + ex.map(e =>
        '<button class="bs-card" style="text-align:left;cursor:pointer" data-bs-action="export" data-export="' + e.id + '">' +
        '<h4>' + esc(e.name) + '</h4><p>' + esc(e.desc) + '</p></button>').join('') + '</div>';
  }

  bsAccount() {
    const cfg = this.app.config || {};
    return this.bsTitle('账户') +
      '<div class="bs-account"><span class="avatar lg">本</span><div><div class="nm">本地用户</div><div class="sub">Office 2019 网页版 · ' + esc(cfg.edition || 'local') + ' 通道</div></div></div>' +
      '<div class="bs-card"><h4>产品信息</h4><p>Office 2019 网页复刻 · 版本 ' + esc(cfg.version || '2019.1.0') + ' · 构建 ' + esc(cfg.build || 'local') + '</p>' +
      '<p style="margin-top:6px">本应用是独立实现，与 Microsoft 无关联；不包含 Microsoft 的代码、素材或图标。</p></div>' +
      '<div class="bs-card"><h4>登录</h4><p>网页版没有 Microsoft 账户登录，也不会上传你的文档。所有内容只写入本机服务端的数据目录。</p></div>';
  }

  bsOptions() {
    const theme = (this.app.getTheme && this.app.getTheme()) || 'colorful';
    return this.bsTitle('选项') +
      '<div class="bs-options"><h2 style="margin-top:0">常规</h2>' +
      '<div class="opt-row"><div>Office 主题</div><div><div class="theme-choices">' +
      [['colorful', '彩色'], ['white', '白色'], ['dark', '深灰色']].map(([id, label]) =>
        '<div class="theme-choice ' + (theme === id ? 'on' : '') + '" data-bs-action="theme" data-theme="' + id + '"><div class="sw"><div class="bar"></div><div class="body"><i></i><i></i><i></i></div></div><div class="cap">' + label + '</div></div>').join('') +
      '</div><p class="desc" style="margin-top:6px">主题会改变标题栏和功能区的明暗；文档内容不变。</p></div></div>' +
      '<div class="opt-row"><div>保存</div><div><label class="check"><input type="checkbox" checked data-bs-action="option-toggle" data-option="autosave"> 自动保存（停止输入约 1 秒后）</label>' +
      '<p class="desc">关闭自动保存后，按 Ctrl+S 手动保存。</p></div></div>' +
      '<div class="opt-row"><div>本地数据</div><div><button class="btn" data-bs-action="clear-local">清除浏览器本地缓存</button><p class="desc">只清除离线缓存与最近列表，不影响服务端文档。</p></div></div>' +
      '<div class="opt-row"><div>关于</div><div><button class="btn" data-bs-action="about">关于 Office 2019 网页版</button></div></div></div>';
  }

  about() {
    this.dialog({
      title: '关于 Office 2019 网页版',
      body: '<div style="text-align:center;padding:8px 0"><div style="font-size:22px;font-weight:600;color:#201f1e">Office 2019</div><div class="muted" style="margin:4px 0 14px">网页版 · 独立复刻</div>' +
        '<p style="text-align:left">本应用在浏览器中重新实现了 Word、Excel、PowerPoint、OneNote 与 Outlook 的界面和核心编辑体验。它不包含 Microsoft 的代码、素材或图标，与 Microsoft 无关联。</p>' +
        '<p style="text-align:left">版本 ' + esc((this.app.config || {}).version || '2019.1.0') + ' · 构建 ' + esc((this.app.config || {}).build || 'local') + '</p></div>',
      footer: [{ label: '确定', primary: true }]
    });
  }

  tellme() {
    this.dialog({
      title: '告诉我们您想做什么',
      body: '<div><input class="office-input" id="tellme-input" style="width:100%;height:30px" placeholder="输入你要执行的操作，例如：插入表格、加粗、打印"></div>' +
        '<div id="tellme-results" style="margin-top:12px;max-height:260px;overflow:auto"></div>',
      wide: false,
      footer: [{ label: '关闭' }],
      onMount: (dlg) => {
        const input = qs('#tellme-input', dlg);
        const results = qs('#tellme-results', dlg);
        const items = this.commandIndex();
        const render = (q) => {
          const hits = items.filter(i => !q || (i.label + ' ' + i.cmd).toLowerCase().includes(q.toLowerCase())).slice(0, 10);
          results.innerHTML = hits.map(i => '<button class="menu-item" style="width:100%" data-tellme="' + i.cmd + '">' + '<span class="mi-ico">' + icon(i.icon || 'empty', 15) + '</span>' + esc(i.label) + '</button>').join('') || '<p class="muted">没有找到命令。</p>';
        };
        render('');
        input.addEventListener('input', () => render(input.value));
        results.addEventListener('click', (ev) => {
          const b = ev.target.closest('[data-tellme]');
          if (!b) return;
          this.closeTopDialog(); this.runCommand(b.dataset.tellme, null, null);
        });
        setTimeout(() => input.focus(), 30);
      }
    });
  }

  commandIndex() {
    const out = [];
    for (const tab of this.tabs) for (const g of tab.groups || []) {
      const walk = (item) => {
        if (!item) return;
        if (item.type === 'col') { (item.rows || []).forEach(r => r.forEach(walk)); return; }
        if (item.cmd && item.label) out.push({ cmd: item.cmd, label: item.label + (tab.label ? '（' + tab.label + '）' : ''), icon: item.icon });
      };
      (g.items || []).forEach(walk);
    }
    return out;
  }

  help() {
    this.dialog({
      title: 'Office 2019 网页版 · 帮助',
      wide: true,
      body: '<h3 style="margin-top:0">常用快捷键</h3>' +
        '<table style="width:100%;border-collapse:collapse;font-size:12px">' +
        '<tr><td style="padding:5px 0">保存</td><td><kbd>Ctrl+S</kbd></td><td>撤销 / 重做</td><td><kbd>Ctrl+Z</kbd> / <kbd>Ctrl+Y</kbd></td></tr>' +
        '<tr><td>新建</td><td><kbd>Ctrl+N</kbd></td><td>打开</td><td><kbd>Ctrl+O</kbd></td></tr>' +
        '<tr><td>打印</td><td><kbd>Ctrl+P</kbd></td><td>查找</td><td><kbd>Ctrl+F</kbd></td></tr>' +
        '<tr><td>加粗 / 斜体 / 下划线</td><td><kbd>Ctrl+B</kbd> / <kbd>Ctrl+I</kbd> / <kbd>Ctrl+U</kbd></td><td>折叠功能区</td><td><kbd>Ctrl+F1</kbd></td></tr></table>' +
        '<p class="muted" style="margin-top:14px">Word：Ctrl+Enter 插入分页符；Excel：F2 编辑单元格、Ctrl+1 设置单元格格式；PowerPoint：F5 放映、Ctrl+M 新建幻灯片。</p>',
      footer: [{ label: '确定', primary: true }]
    });
  }

  /* ---------------- 对话框 ---------------- */
  dialog(opts = {}) {
    const mask = h('div', { class: 'modal-mask' });
    const dlg = h('div', { class: 'dialog' + (opts.wide ? ' wide' : '') + (opts.narrow ? ' narrow' : '') });
    const head = h('div', { class: 'dialog-head' }, opts.title || 'Office', h('button', { class: 'x', html: icon('close', 12) }));
    const body = h('div', { class: 'dialog-body' });
    if (opts.body instanceof Node) body.appendChild(opts.body); else body.innerHTML = opts.body || '';
    const foot = h('div', { class: 'dialog-foot' });
    const ctrl = {
      el: dlg, mask, body,
      close: () => { mask.remove(); this.dialogStack = this.dialogStack.filter(d => d !== ctrl); if (opts.onClose) opts.onClose(); },
    };
    const footer = opts.footer || [{ label: '取消' }, { label: '确定', primary: true }];
    for (const btnSpec of footer) {
      const b = h('button', { class: 'btn' + (btnSpec.primary ? ' primary' : '') }, btnSpec.label);
      b.addEventListener('click', async () => {
        if (btnSpec.action) { const keep = await btnSpec.action(ctrl); if (keep === false) return; }
        if (!btnSpec.keepOpen) ctrl.close();
      });
      foot.appendChild(b);
    }
    head.querySelector('.x').addEventListener('click', () => ctrl.close());
    dlg.appendChild(head); dlg.appendChild(body); dlg.appendChild(foot);
    mask.appendChild(dlg);
    mask.addEventListener('mousedown', (ev) => { if (ev.target === mask && opts.maskClose !== false) ctrl.close(); });
    qs('#modal-root').appendChild(mask);
    this.dialogStack.push(ctrl);
    if (opts.onMount) setTimeout(() => opts.onMount(dlg, ctrl), 0);
    return ctrl;
  }
  closeTopDialog() {
    const d = this.dialogStack[this.dialogStack.length - 1];
    if (d) d.close();
  }
  alert(message, title = 'Office') {
    return this.dialog({ title, body: '<p style="margin:0">' + message + '</p>', footer: [{ label: '确定', primary: true }] });
  }
  confirm(message, title = '确认') {
    return new Promise((resolve) => {
      this.dialog({
        title, body: '<p style="margin:0">' + message + '</p>',
        footer: [{ label: '取消', action: () => resolve(false) }, { label: '确定', primary: true, action: () => resolve(true) }],
        onClose: () => resolve(false)
      });
    });
  }
  prompt(message, value = '', title = '输入') {
    return new Promise((resolve) => {
      const input = h('input', { class: 'office-input', style: 'width:100%', value });
      let done = false;
      this.dialog({
        title, body: h('div', {}, h('p', { style: 'margin:0 0 8px' }, message), input),
        footer: [{ label: '取消', action: () => { done = true; resolve(null); } }, { label: '确定', primary: true, action: () => { done = true; resolve(input.value); } }],
        onClose: () => { if (!done) resolve(null); },
        onMount: () => { input.focus(); input.select(); }
      });
      input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { done = true; resolve(input.value); this.closeTopDialog(); } });
    });
  }

  /* ---------------- 菜单 / 调色板 ---------------- */
  menu(anchor, items) {
    this.closeMenu();
    const menu = h('div', { class: 'menu' });
    for (const item of items) {
      if (!item) continue;
      if (item.sep) { menu.appendChild(h('div', { class: 'menu-sep' })); continue; }
      if (item.header) { menu.appendChild(h('div', { class: 'menu-label' }, item.header)); continue; }
      const b = h('button', { class: 'menu-item' + (item.danger ? ' danger' : ''), disabled: item.disabled },
        h('span', { class: 'mi-ico', html: item.icon ? icon(item.icon, 15) : '' }),
        h('span', {}, item.label),
        item.shortcut ? h('span', { class: 'shortcut' }, item.shortcut) : null
      );
      if (!item.disabled) b.addEventListener('click', () => { this.closeMenu(); item.action && item.action(); });
      menu.appendChild(b);
    }
    document.body.appendChild(menu);
    const rect = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: 200, top: 100, bottom: 120 };
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    let left = rect.left, top = rect.bottom + 2;
    if (left + mw > innerWidth - 8) left = Math.max(8, innerWidth - mw - 8);
    if (top + mh > innerHeight - 8) top = Math.max(8, rect.top - mh - 2);
    menu.style.left = left + 'px'; menu.style.top = top + 'px';
    this._menu = menu;
    setTimeout(() => {
      this._outside = on(document, 'mousedown', (ev) => { if (!menu.contains(ev.target)) this.closeMenu(); });
      this._escMenu = on(document, 'keydown', (ev) => { if (ev.key === 'Escape') this.closeMenu(); });
    }, 0);
    return menu;
  }
  closeMenu() {
    if (this._menu) { this._menu.remove(); this._menu = null; }
    if (this._outside) { this._outside(); this._outside = null; }
    if (this._escMenu) { this._escMenu(); this._escMenu = null; }
  }

  palette(anchor, colors, cb) {
    const menu = h('div', { class: 'menu', style: 'min-width:190px;padding:8px' });
    menu.appendChild(h('div', { class: 'menu-label', style: 'padding-left:2px' }, '主题颜色'));
    const grid = h('div', { style: 'display:grid;grid-template-columns:repeat(10,18px);gap:4px' });
    for (const c of colors) {
      const b = h('button', { title: c, style: 'width:18px;height:18px;border-radius:1px;border:1px solid rgba(0,0,0,.2);background:' + c });
      b.addEventListener('click', () => { this.closeMenu(); cb(c); });
      grid.appendChild(b);
    }
    menu.appendChild(grid);
    menu.appendChild(h('div', { class: 'menu-sep' }));
    const custom = h('button', { class: 'menu-item' }, h('span', { class: 'mi-ico', html: icon('colors', 15) }), '其他颜色…');
    custom.addEventListener('click', () => { this.closeMenu(); this.pickColor(cb); });
    menu.appendChild(custom);
    document.body.appendChild(menu);
    const rect = anchor.getBoundingClientRect();
    menu.style.left = Math.min(rect.left, innerWidth - 210) + 'px';
    menu.style.top = Math.min(rect.bottom + 2, innerHeight - 220) + 'px';
    this._menu = menu;
    setTimeout(() => {
      this._outside = on(document, 'mousedown', (ev) => { if (!menu.contains(ev.target)) this.closeMenu(); });
    }, 0);
  }
  pickColor(cb) {
    this.dialog({
      title: '颜色', narrow: true,
      body: '<div class="field"><label>颜色</label><div class="grow"><input type="color" id="pick-color" value="#c00000" style="width:60px;height:30px;border:1px solid #c8c6c4;background:#fff"></div></div>',
      footer: [{ label: '取消' }, { label: '确定', primary: true, action: (d) => { const v = qs('#pick-color', d.el).value; setTimeout(() => cb(v), 0); } }]
    });
  }

  toast(message, type = 'info', ms = 2200) {
    const wrap = qs('#toast-root');
    const t = h('div', { class: 'toast ' + type }, h('span', { class: 'dot' }), h('span', {}, message));
    wrap.appendChild(t);
    setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .2s'; setTimeout(() => t.remove(), 220); }, ms);
  }

  /* ---------------- 主题 ---------------- */
  applyTheme(theme) {
    document.body.dataset.theme = theme || 'colorful';
    const dark = theme === 'dark';
    const white = theme === 'white';
    this.el && this.el.classList.toggle('theme-dark', dark);
    this.el && this.el.classList.toggle('theme-white', white);
  }
}
