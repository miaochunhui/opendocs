/* OneNote 2019 网页版 */
import { h, qs, qsa, on, delegate, esc, debounce, fmtDate, download, pickFile, clamp } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { Shell, big, small, col, combo, color } from '../core/shell.js';
import { api, listDocuments, getDocument, createDocument, updateDocument, touchRecent } from '../core/api.js';

export const KIND = 'onenote';
export const APP_LABEL = 'OneNote';
const COLORS = ['#7719aa', '#2b579a', '#217346', '#b7472a', '#0f6cbd', '#bf9000'];
export const TEMPLATES = [
  { id: 'blank', name: '空白笔记本', desc: '一个笔记本、一个分区、一页' },
  { id: 'project', name: '项目笔记', desc: '项目计划、会议、待办' },
  { id: 'meeting', name: '会议记录', desc: '议程、讨论与行动项' },
  { id: 'class', name: '课堂笔记', desc: '课程、知识点与作业' },
];

function nid(prefix) { return prefix + '-' + Math.random().toString(36).slice(2, 9); }
function page(title, html) { return { id: nid('p'), title, html, updated: new Date().toISOString() }; }

export function createPayload(template = 'blank') {
  if (template === 'project') return projectPayload();
  if (template === 'meeting') return meetingPayload();
  if (template === 'class') return classPayload();
  return {
    schema: 1,
    notebooks: [{ id: nid('n'), name: '我的笔记本', color: '#7719aa', sections: [
      { id: nid('s'), name: '快速笔记', color: '#7719aa', pages: [page('欢迎使用 OneNote', '<h1>欢迎使用 OneNote 网页版</h1><p>这是一个可以随手记录的笔记本。左侧切换笔记本、分区和页面，中间直接输入。</p><ul><li>支持标题、列表、表格、图片与待办标签。</li><li>内容保存在本机服务端，不经过 Microsoft 云。</li></ul>')] }
    ] }],
    active: { n: 0, s: 0, p: 0 },
    template,
  };
}
function projectPayload() {
  return {
    schema: 1,
    notebooks: [{ id: nid('n'), name: '项目笔记', color: '#7719aa', sections: [
      { id: nid('s'), name: '项目计划', color: '#7719aa', pages: [
        page('项目概览', '<h1>Office 2019 网页版</h1><p><b>目标：</b>在浏览器里复刻 Office 2019 的界面与核心编辑体验。</p><h2>范围</h2><ul><li>Word / Excel / PowerPoint / OneNote / Outlook</li><li>生产与开发双入口</li><li>文档保存在本机服务端</li></ul><h2>里程碑</h2><table><tr><th>阶段</th><th>状态</th></tr><tr><td>界面外壳</td><td>完成</td></tr><tr><td>核心编辑器</td><td>完成</td></tr><tr><td>公网验收</td><td>进行中</td></tr></table>'),
        page('风险与决策', '<h2>已知边界</h2><p>不读写 Office 二进制格式；不接 Microsoft 365 云。</p><h2>决策</h2><p>先做高频功能，再用保真度台账跟踪缺口。</p>'),
      ] },
      { id: nid('s'), name: '会议记录', color: '#217346', pages: [page('2026-10-17 周会', '<h2>参会</h2><p>产品、前端、infra</p><h2>结论</h2><ul><li>两个入口同时上线。</li><li>文档页与主页入口同批发布。</li></ul><h2>待办</h2><label><input type="checkbox" checked> 完成公网验收</label><br><label><input type="checkbox"> 补充导入导出</label>')] },
      { id: nid('s'), name: '待办', color: '#b7472a', pages: [page('本周待办', '<h2>本周</h2><label><input type="checkbox" checked> 完成部署</label><br><label><input type="checkbox" checked> 写文档</label><br><label><input type="checkbox"> 性能优化</label><br><label><input type="checkbox"> 无障碍检查</label>')] },
    ] }],
    active: { n: 0, s: 0, p: 0 }, template: 'project',
  };
}
function meetingPayload() {
  return {
    schema: 1,
    notebooks: [{ id: nid('n'), name: '会议记录', color: '#0f6cbd', sections: [{ id: nid('s'), name: '周会', color: '#0f6cbd', pages: [
      page('周会 2026-10-17', '<h2>议程</h2><ol><li>项目进度</li><li>风险</li><li>下周计划</li></ol><h2>讨论</h2><p>本周完成 Office 2019 网页版首轮交付。</p><h2>行动项</h2><label><input type="checkbox"> 发布文档页</label><br><label><input type="checkbox"> 通知用户</label>'),
    ] }] }],
    active: { n: 0, s: 0, p: 0 }, template: 'meeting',
  };
}
function classPayload() {
  return {
    schema: 1,
    notebooks: [{ id: nid('n'), name: '课堂笔记', color: '#217346', sections: [{ id: nid('s'), name: '信息技术', color: '#217346', pages: [
      page('第 1 课 · Office 2019', '<h1>第 1 课 · Office 2019</h1><h2>知识点</h2><ul><li>Word：文档与排版</li><li>Excel：表格与公式</li><li>PowerPoint：演示与放映</li></ul><h2>作业</h2><p>用三个应用各完成一个小作品，并保存到本机服务端。</p>'),
    ] }] }],
    active: { n: 0, s: 0, p: 0 }, template: 'class',
  };
}

export class OneNoteApp {
  constructor({ doc, config }) {
    this.doc = doc;
    this.config = config || {};
    this.payload = normalizePayload(doc.payload);
    this.sel = Object.assign({ n: 0, s: 0, p: 0 }, this.payload.active || {});
    this.sel.n = clamp(this.sel.n, 0, this.payload.notebooks.length - 1);
    this.sel.s = clamp(this.sel.s, 0, this.nb.sections.length - 1);
    this.sel.p = clamp(this.sel.p, 0, this.section.pages.length - 1);
    this.theme = localStorage.getItem('office2019.theme') || 'colorful';
    this.recentDocs = [];
    this._save = debounce(() => this.save(true), 800);
    this.savedRange = null;
  }
  get nb() { return this.payload.notebooks[this.sel.n]; }
  get section() { return this.nb.sections[this.sel.s]; }
  get page() { return this.section.pages[this.sel.p] || this.section.pages[0]; }

  mount(root) {
    this.tabs = buildTabs();
    this.shell = new Shell({ kind: KIND, appLabel: APP_LABEL, docName: this.doc.name, tabs: this.tabs, app: this,
      onSave: () => this.save(false), onClose: () => this.close(), onCommand: (c,a,e) => this.exec(c,a,e), onZoom: (z) => {}, statusLeft: '' });
    this.workspace = this.shell.mount(root);
    this.shell.applyTheme(this.theme);
    this.workspace.classList.add('onenote');
    this.workspace.innerHTML = '<aside class="on-left" aria-label="笔记本和分区"><div class="on-left-head">' + icon('note', 17) + '<span>' + esc(this.doc.name) + '</span></div><div class="on-notebooks" id="on-notebooks"></div></aside>' +
      '<aside class="on-sections" aria-label="分区"><div class="on-sec-head"><span>分区</span><button class="icon-btn" id="on-add-section" title="新建分区">' + icon('new', 14) + '</button></div><div id="on-sections"></div></aside>' +
      '<aside class="on-pages" aria-label="页面"><div class="on-pages-head"><span>页面</span><button class="icon-btn" id="on-add-page" title="新建页面">' + icon('new', 14) + '</button></div><div id="on-pages"></div></aside>' +
      '<div class="on-canvas"><div class="on-canvas-inner"><div class="on-page-title" id="on-title" contenteditable="true"></div><div class="on-meta" id="on-meta"></div><div class="on-editor" id="on-editor" contenteditable="true" spellcheck="true"></div></div></div>';
    this.nbEl = qs('#on-notebooks', this.workspace); this.secEl = qs('#on-sections', this.workspace); this.pagesEl = qs('#on-pages', this.workspace);
    this.titleEl = qs('#on-title', this.workspace); this.metaEl = qs('#on-meta', this.workspace); this.editor = qs('#on-editor', this.workspace);
    qs('#on-add-section', this.workspace).onclick = () => this.addSection();
    qs('#on-add-page', this.workspace).onclick = () => this.addPage();
    this.renderPanes(); this.renderPage(); this.bind();
    this.shell.setStatusLeft('<span class="st-item">' + esc(this.nb.name) + ' · ' + esc(this.section.name) + '</span><span class="st-sep"></span><span class="st-item" id="on-count"></span>');
    this.updateCount(); touchRecent(this.doc); this.loadRecent();
  }
  destroy() { this._save.cancel(); if (this.shell) this.shell.destroy(); }

  renderPanes() {
    this.nbEl.innerHTML = this.payload.notebooks.map((n, i) => '<button class="on-nb' + (i === this.sel.n ? ' on' : '') + '" data-nb="' + i + '"><span class="dot" style="background:' + n.color + '"></span><span style="flex:1;text-align:left">' + esc(n.name) + '</span></button>').join('') + '<button class="on-nb" id="on-add-nb" style="color:#605e5c"><span style="width:9px"></span>+ 新建笔记本</button>';
    this.secEl.innerHTML = this.nb.sections.map((s, i) => '<button class="on-sec' + (i === this.sel.s ? ' on' : '') + '" data-sec="' + i + '"><span class="tabcolor" style="background:' + s.color + '"></span><span style="flex:1;text-align:left">' + esc(s.name) + '</span></button>').join('');
    const pages = this.section.pages;
    this.pagesEl.innerHTML = pages.map((p, i) => '<div class="on-page-item' + (i === this.sel.p ? ' on' : '') + '" data-page="' + i + '"><div class="t">' + esc(p.title || '无标题页面') + '</div><div class="d">' + fmtDate(p.updated) + '</div></div>').join('');
    this.nbEl.querySelectorAll('[data-nb]').forEach(b => b.onclick = () => { this.sel.n = Number(b.dataset.nb); this.sel.s = 0; this.sel.p = 0; this.renderPanes(); this.renderPage(); });
    this.secEl.querySelectorAll('[data-sec]').forEach(b => b.onclick = () => { this.sel.s = Number(b.dataset.sec); this.sel.p = 0; this.renderPanes(); this.renderPage(); });
    this.pagesEl.querySelectorAll('[data-page]').forEach(b => b.onclick = () => { this.saveCurrent(); this.sel.p = Number(b.dataset.page); this.renderPanes(); this.renderPage(); });
    const addNb = qs('#on-add-nb', this.nbEl); if (addNb) addNb.onclick = () => this.addNotebook();
  }

  renderPage() {
    const p = this.page;
    this.titleEl.textContent = p.title || '';
    this.metaEl.textContent = '最后修改：' + fmtDate(p.updated) + '　·　' + this.nb.name + ' / ' + this.section.name;
    this.editor.innerHTML = p.html || '<p><br></p>';
    this.editor.oninput = () => { p.html = this.editor.innerHTML; p.updated = new Date().toISOString(); this._save(); this.updateCount(); };
    this.titleEl.oninput = () => { p.title = this.titleEl.textContent.trim() || '无标题页面'; p.updated = new Date().toISOString(); this._save(); this.renderPanes(); };
    this.editor.onkeyup = () => { this.saveRange(); this.updateCount(); };
    this.editor.onmouseup = () => this.saveRange();
  }

  saveCurrent() {
    if (!this.page) return;
    const next = this.editor.innerHTML;
    if (this.page.html !== next) {
      this.page.history = Array.isArray(this.page.history) ? this.page.history : [];
      this.page.history.unshift({ at: new Date().toISOString(), html: this.page.html || '', title: this.page.title });
      this.page.history = this.page.history.slice(0, 20);
    }
    this.page.html = next;
    this.page.title = this.titleEl.textContent.trim() || '无标题页面';
  }
  saveRange() { const sel = window.getSelection(); if (sel && sel.rangeCount && this.editor.contains(sel.anchorNode)) this.savedRange = sel.getRangeAt(0).cloneRange(); }
  restoreRange() { this.editor.focus(); if (this.savedRange) { const sel = getSelection(); sel.removeAllRanges(); sel.addRange(this.savedRange); } }

  bind() {
    this.workspace.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); this.save(false); }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'n') { ev.preventDefault(); this.addPage(); }
    });
  }

  updateCount() {
    const text = (this.editor.textContent || '').replace(/\s/g, '');
    const el = qs('#on-count', this.workspace); if (el) el.textContent = text.length + ' 个字符';
  }

  addNotebook() {
    const name = prompt('笔记本名称', '新笔记本'); if (!name) return;
    this.payload.notebooks.push({ id: nid('n'), name, color: COLORS[this.payload.notebooks.length % COLORS.length], sections: [{ id: nid('s'), name: '新分区', color: COLORS[this.payload.notebooks.length % COLORS.length], pages: [page('无标题页面', '')] }] });
    this.sel = { n: this.payload.notebooks.length - 1, s: 0, p: 0 }; this.renderPanes(); this.renderPage(); this._save();
  }
  addSection() {
    const name = prompt('分区名称', '新分区'); if (!name) return;
    this.nb.sections.push({ id: nid('s'), name, color: this.nb.color, pages: [page('无标题页面', '')] });
    this.sel.s = this.nb.sections.length - 1; this.sel.p = 0; this.renderPanes(); this.renderPage(); this._save();
  }
  addPage() {
    this.saveCurrent();
    this.section.pages.splice(this.sel.p + 1, 0, page('无标题页面', ''));
    this.sel.p = this.sel.p + 1; this.renderPanes(); this.renderPage(); this.titleEl.focus(); this._save();
  }
  deletePage() {
    if (this.section.pages.length <= 1) { this.shell.toast('分区至少要保留一页', 'warn'); return; }
    if (!confirm('删除页面「' + this.page.title + '」？')) return;
    this.saveCurrent();
    this.payload.trash = Array.isArray(this.payload.trash) ? this.payload.trash : [];
    this.payload.trash.unshift({ page: JSON.parse(JSON.stringify(this.page)), notebookId: this.nb.id, sectionId: this.section.id, deletedAt: new Date().toISOString() });
    this.payload.trash = this.payload.trash.slice(0, 50);
    this.section.pages.splice(this.sel.p, 1); this.sel.p = Math.max(0, this.sel.p - 1); this.renderPanes(); this.renderPage(); this._save();
  }

  versionsDialog() {
    const history = Array.isArray(this.page.history) ? this.page.history : [];
    const body = document.createElement('div');
    body.innerHTML = history.length ? history.map((h, i) => '<div class="ppt-pane-sec" style="display:flex;justify-content:space-between;gap:10px;align-items:center"><span>' + esc(fmtDate(h.at)) + ' · ' + esc((h.title || '').slice(0, 40)) + '</span><button class="btn btn-sm" data-restore-ver="' + i + '">恢复</button></div>').join('') : '<p class="muted">还没有历史版本；编辑并保存后会自动记录，最多 20 个。</p>';
    body.querySelectorAll('[data-restore-ver]').forEach(b => b.onclick = () => {
      const h = history[Number(b.dataset.restoreVer)];
      this.saveCurrent();
      this.page.html = h.html; this.page.title = h.title || this.page.title; this.page.updated = new Date().toISOString();
      this.renderPanes(); this.renderPage(); this._save(); this.shell.toast('已恢复历史版本');
    });
    this.shell.dialog({ title: '页面版本', wide: true, body, footer: [{ label: '关闭' }] });
  }

  trashDialog() {
    const trash = Array.isArray(this.payload.trash) ? this.payload.trash : [];
    const body = document.createElement('div');
    const render = () => {
      body.innerHTML = trash.length ? trash.map((t, i) => '<div class="ppt-pane-sec" style="display:flex;justify-content:space-between;gap:10px;align-items:center"><span>' + esc(t.page.title) + ' · ' + esc(fmtDate(t.deletedAt)) + '</span><span><button class="btn btn-sm" data-restore="' + i + '">还原</button> <button class="btn btn-sm" data-purge="' + i + '">永久删除</button></span></div>').join('') : '<p class="muted">回收站为空。</p>';
      body.querySelectorAll('[data-restore]').forEach(b => b.onclick = () => {
        const t = trash.splice(Number(b.dataset.restore), 1)[0];
        let nb = this.payload.notebooks.find(n => n.id === t.notebookId) || this.payload.notebooks[0];
        let sec = nb.sections.find(s => s.id === t.sectionId) || nb.sections[0];
        sec.pages.push(t.page); this.payload.trash = trash; this.renderPanes(); this.renderPage(); this._save(); render();
      });
      body.querySelectorAll('[data-purge]').forEach(b => b.onclick = () => { trash.splice(Number(b.dataset.purge), 1); this.payload.trash = trash; this._save(); render(); });
    };
    render();
    this.shell.dialog({ title: '回收站', wide: true, body, footer: [{ label: '清空回收站', action: () => { this.payload.trash = []; this._save(); render(); return false; } }, { label: '关闭' }] });
  }
  renamePage() {
    const name = prompt('页面标题', this.page.title); if (!name) return;
    this.page.title = name; this.renderPanes(); this.renderPage(); this._save();
  }

  exec(cmd, arg, el) {
    const run = (fn) => { this.restoreRange(); fn(); this.page.html = this.editor.innerHTML; this._save(); };
    switch (cmd) {
      case 'save': return this.save(false);
      case 'undo': return run(() => document.execCommand('undo'));
      case 'redo': return run(() => document.execCommand('redo'));
      case 'bold': return run(() => document.execCommand('bold'));
      case 'italic': return run(() => document.execCommand('italic'));
      case 'underline': return run(() => document.execCommand('underline'));
      case 'strike': return run(() => document.execCommand('strikeThrough'));
      case 'highlight': return run(() => document.execCommand('hiliteColor', false, arg || '#fff2a8'));
      case 'style': return run(() => document.execCommand('formatBlock', false, arg || 'p'));
      case 'bullets': return run(() => document.execCommand('insertUnorderedList'));
      case 'numbering': return run(() => document.execCommand('insertOrderedList'));
      case 'checkbox': return run(() => document.execCommand('insertHTML', false, '<label style="display:block;margin:4px 0"><input type="checkbox"> 待办事项</label>'));
      case 'tag': return run(() => { const sel = getSelection(); if (!sel || sel.isCollapsed) { this.shell.toast('先选中文字', 'warn'); return; } const span = document.createElement('span'); span.className = 'tag'; span.textContent = sel.toString(); sel.getRangeAt(0).deleteContents(); sel.getRangeAt(0).insertNode(span); });
      case 'insert-table': return this.tableDialog();
      case 'insert-image': return this.insertImage();
      case 'pen': case 'highlighter': return this.openInk(cmd === 'highlighter');
      case 'ink-to-text': return this.shell.toast('当前为手写画布，未接入离线 OCR；墨迹会作为图片保留，不做文本转换。', 'warn');
      case 'insert-time': return run(() => document.execCommand('insertText', false, fmtDate(new Date().toISOString())));
      case 'add-page': return this.addPage();
      case 'add-section': return this.addSection();
      case 'add-notebook': return this.addNotebook();
      case 'delete-page': return this.deletePage();
      case 'versions': return this.versionsDialog();
      case 'recycle': return this.trashDialog();
      case 'rename-page': return this.renamePage();
      case 'word-count': return this.shell.alert('当前页面：' + (this.editor.textContent || '').replace(/\s/g, '').length + ' 个字符。');
      case 'help': return this.shell.help();
      case 'options': return this.shell.openBackstage('options');
      case 'account': return this.shell.openBackstage('account');
      case 'find': return this.shell.prompt('在页面中查找', '', '查找').then(q => { if (q) { if (!window.find(q)) this.shell.toast('没有找到「' + q + '」', 'warn'); } });
      default: return this.shell.toast('「' + cmd + '」尚未实现（已登记在保真度台账）。');
    }
  }

  tableDialog() {
    const rows = 3, cols = 3;
    this.restoreRange();
    let html = '<table><tbody>';
    for (let r = 0; r < rows; r++) { html += '<tr>'; for (let c = 0; c < cols; c++) html += '<td>' + (r === 0 ? '列 ' + (c + 1) : '&nbsp;') + '</td>'; html += '</tr>'; }
    html += '</tbody></table>';
    document.execCommand('insertHTML', false, html); this.page.html = this.editor.innerHTML; this._save();
  }
  async insertImage() {
    const file = await pickFile('image/png,image/jpeg,image/webp,image/gif');
    if (!file) return;
    if (file.size > 6 * 1024 * 1024) { this.shell.toast('图片超过 6 MB 上限', 'error'); return; }
    const src = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
    this.restoreRange(); document.execCommand('insertHTML', false, '<img src="' + src + '" style="max-width:100%;height:auto" alt="' + esc(file.name) + '">'); this.page.html = this.editor.innerHTML; this._save();
  }

  openInk(highlighter = false) {
    const body = document.createElement('div');
    body.innerHTML = '<p class="hint" style="margin-top:0">用鼠标/触控笔在画布上书写；插入后作为图片保存。离线 OCR 未接入。</p><canvas width="900" height="420" style="width:100%;max-width:900px;border:1px solid #d2d0ce;border-radius:4px;background:#fff;touch-action:none;cursor:crosshair"></canvas>';
    const canvas = body.querySelector('canvas');
    const ctx = canvas.getContext('2d');
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.lineWidth = highlighter ? 16 : 2.5;
    ctx.strokeStyle = highlighter ? 'rgba(255,214,102,.55)' : '#201f1e';
    let drawing = false, last = null;
    const pos = (ev) => { const r = canvas.getBoundingClientRect(); return { x: (ev.clientX - r.left) * (canvas.width / r.width), y: (ev.clientY - r.top) * (canvas.height / r.height) }; };
    canvas.addEventListener('pointerdown', (ev) => { drawing = true; last = pos(ev); canvas.setPointerCapture(ev.pointerId); });
    canvas.addEventListener('pointermove', (ev) => { if (!drawing) return; const p = pos(ev); ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke(); last = p; });
    canvas.addEventListener('pointerup', () => { drawing = false; last = null; });
    canvas.addEventListener('pointercancel', () => { drawing = false; last = null; });
    this.shell.dialog({
      title: highlighter ? '荧光笔' : '笔', wide: true, body,
      footer: [{ label: '清除', keepOpen: true, action: () => { ctx.clearRect(0, 0, canvas.width, canvas.height); return false; } }, { label: '取消' }, { label: '插入墨迹', primary: true, action: () => {
        const src = canvas.toDataURL('image/png');
        this.restoreRange();
        document.execCommand('insertHTML', false, '<img class="ink" src="' + src + '" alt="手写墨迹" style="max-width:100%;height:auto;display:block;margin:10px 0">');
        this.page.html = this.editor.innerHTML; this._save();
      } }]
    });
  }

  async save(silent = false) {
    this.saveCurrent(); this.payload.active = this.sel; this.shell.setSaveState('saving');
    try { const res = await updateDocument(this.doc.id, { name: this.doc.name, payload: this.payload }); this.doc = res.document || this.doc; this.shell.setSaveState('saved'); if (!silent) this.shell.toast('已保存到本机服务端'); return true; }
    catch (err) { this.shell.setSaveState('error', '保存失败：' + err.message); if (!silent) this.shell.toast('保存失败：' + err.message, 'error'); return false; }
  }
  async saveAs() { const name = await this.shell.prompt('笔记本名称', this.doc.name, '另存为'); if (!name) return; try { const res = await createDocument(KIND, name, this.payload); this.doc = res.document; touchRecent(this.doc); this.shell.setDocName(this.doc.name); location.hash = '#/onenote/' + this.doc.id; } catch (err) { this.shell.toast('另存为失败：' + err.message, 'error'); } }
  async close() { const ok = await this.save(true); if (!ok) { const leave = await this.shell.confirm('笔记没有保存成功，仍要关闭吗？'); if (!leave) return; } location.hash = '#/'; }
  async newFromTemplate(id) { const tpl = TEMPLATES.find(t => t.id === id) || TEMPLATES[0]; try { const res = await createDocument(KIND, tpl.id === 'blank' ? '笔记本1' : tpl.name, createPayload(tpl.id)); touchRecent(res.document); location.hash = '#/onenote/' + res.document.id; } catch (err) { this.shell.toast('新建失败：' + err.message, 'error'); } }
  async openDoc(id) { if (!id || id === '__recent__') { this.shell.renderBackstage('open', qs('.bs-main', this.shell.backstageEl)); return; } try { const res = await getDocument(id); touchRecent(res.document); location.hash = '#/onenote/' + res.document.id; } catch (_) {} }
  async loadRecent() { try { const res = await listDocuments(KIND); this.recentDocs = (res.documents || []).filter(d => d.id !== this.doc.id); this.shell.recentDocs = this.recentDocs; } catch (_) { this.recentDocs = []; } }
  print() { this.save(true); setTimeout(() => window.print(), 120); }
  printPreview() { return '<h3>' + esc(this.page.title) + '</h3>' + this.page.html.replace(/<img[^>]*>/g, '').slice(0, 2400); }
  info() { return [['笔记本', esc(this.nb.name)], ['分区', esc(this.section.name)], ['页面', esc(this.page.title)], ['字符数', String((this.editor.textContent || '').replace(/\s/g, '').length)], ['修改时间', fmtDate(this.page.updated)], ['格式', 'Office 2019 OneNote 网页格式（JSON）']]; }
  exports() { return [{ id: 'html', name: '网页 (.html)', desc: '导出当前页面' }, { id: 'pdf', name: 'PDF（打印）', desc: '调用浏览器打印' }]; }
  exportAs(id) { if (id === 'pdf') return this.print(); if (id === 'html') { const html = '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(this.page.title) + '</title><style>body{font-family:Calibri,"Noto Sans SC",sans-serif;max-width:820px;margin:40px auto;line-height:1.7;padding:0 20px}h1{color:#5b1382}h2{color:#5b1382}table{border-collapse:collapse;width:100%}td,th{border:1px solid #d2d0ce;padding:6px 8px}.tag{background:#fff2a8}</style></head><body><h1>' + esc(this.page.title) + '</h1>' + this.page.html + '</body></html>'; return download(this.page.title + '.html', html, 'text/html;charset=utf-8'); } }
  share() { navigator.clipboard.writeText(location.href).then(() => this.shell.toast('链接已复制')).catch(() => this.shell.toast('浏览器拒绝访问剪贴板', 'warn')); }
  setTheme(theme) { this.theme = theme; localStorage.setItem('office2019.theme', theme); this.shell.applyTheme(theme); this.shell.openBackstage('options'); }
  getTheme() { return this.theme; }
  setOption(key, value) { if (key === 'autosave') localStorage.setItem('office2019.autosave', value ? '1' : '0'); }
  clearLocal() { localStorage.removeItem('office2019.recent.v1'); this.shell.toast('已清除浏览器本地缓存'); }
}

function normalizePayload(p) {
  if (!p || !Array.isArray(p.notebooks) || !p.notebooks.length) return createPayload('blank');
  if (!Array.isArray(p.trash)) p.trash = [];
  p.notebooks.forEach(n => { if (!Array.isArray(n.sections) || !n.sections.length) n.sections = [{ id: nid('s'), name: '新分区', color: n.color || '#7719aa', pages: [page('无标题页面', '')] }]; n.sections.forEach(s => { if (!Array.isArray(s.pages) || !s.pages.length) s.pages = [page('无标题页面', '')]; }); });
  return p;
}

function buildTabs() {
  return [
    { id: 'home', label: '开始', groups: [
      { label: '剪贴板', items: [big('paste', 'paste', '粘贴', { dropdown: true }), col([small('cut', 'cut', '剪切'), small('copy', 'copy', '复制')])] },
      { label: '基本文本', items: [col([small('bold', 'bold', ''), small('italic', 'italic', ''), small('underline', 'underline', '')]), color('highlight', '', '#fff2a8', { icon: 'highlight' })] },
      { label: '样式', items: [combo('style', 'p', [{ value: 'p', label: '正文' }, { value: 'h1', label: '标题 1' }, { value: 'h2', label: '标题 2' }, { value: 'blockquote', label: '引用' }], 'wide')] },
      { label: '标签', items: [big('checkbox', 'checkbox', '待办'), big('tag', 'tag', '标记')] },
      { label: '插入', items: [big('insert-table', 'table', '表格'), big('insert-image', 'image', '图片'), big('insert-time', 'date', '日期')] },
      { label: '页面', items: [big('add-page', 'new', '新页面'), big('delete-page', 'trash', '删除页面'), big('rename-page', 'format', '重命名')] }
    ] },
    { id: 'insert', label: '插入', groups: [
      { label: '页面', items: [big('add-page', 'new', '新页面')] },
      { label: '表格', items: [big('insert-table', 'table', '表格')] },
      { label: '插图', items: [big('insert-image', 'image', '图片')] },
      { label: '时间', items: [big('insert-time', 'date', '日期和时间')] },
      { label: '标签', items: [big('checkbox', 'checkbox', '待办'), big('tag', 'tag', '重要')] }
    ] },
    { id: 'draw', label: '绘图', groups: [
      { label: '工具', items: [big('pen', 'pen', '笔'), big('highlighter', 'highlight', '荧光笔'), big('eraser', 'eraser', '橡皮擦')] },
      { label: '转换', items: [big('ink-to-text', 'format', '墨迹转文本')] }
    ] },
    { id: 'history', label: '历史记录', groups: [
      { label: '页面版本', items: [big('versions', 'history', '页面版本'), big('recycle', 'trash', '回收站')] },
      { label: '笔记本', items: [big('sync', 'refresh', '同步')] }
    ] },
    { id: 'review', label: '审阅', groups: [
      { label: '校对', items: [big('spell', 'spell', '拼写检查'), big('word-count', 'wordcount', '字数统计')] },
      { label: '批注', items: [big('comment', 'comment', '新建批注')] }
    ] },
    { id: 'view', label: '视图', groups: [
      { label: '视图', items: [big('view-normal', 'pageview', '普通视图'), big('view-full', 'fitpage', '全页视图')] },
      { label: '显示', items: [big('view-pages', 'navpane', '页面列表'), big('view-sections', 'columns', '分区列表')] }
    ] },
    { id: 'help', label: '帮助', groups: [{ label: '帮助', items: [big('help', 'help', '帮助')] }] }
  ];
}

export const ONENOTE_APP = { kind: KIND, label: APP_LABEL, templates: TEMPLATES, createPayload, App: OneNoteApp, color: '#7719aa', letter: 'N' };
