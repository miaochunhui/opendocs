/* Word 2019 网页版 */
import { h, qs, qsa, on, delegate, esc, debounce, fmtDate, download, pickFile, safeHtml, clamp } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { Shell, big, small, col, combo, color } from '../core/shell.js';
import { api, listDocuments, getDocument, createDocument, updateDocument, touchRecent, getRecent, exportDocument, importDocument } from '../core/api.js';

export const KIND = 'word';
export const APP_LABEL = 'Word';
const FONTS = ['Calibri', 'Arial', 'Times New Roman', 'Georgia', '宋体', '微软雅黑', '等线', '黑体', '仿宋', '楷体'];
const SIZES = ['8', '9', '10', '10.5', '11', '12', '14', '16', '18', '20', '22', '24', '28', '32', '36', '48', '72'];
const COLOR_GRID = ['#000000','#404040','#595959','#7f7f7f','#a5a5a5','#c9c9c9','#e7e6e6','#ffffff','#c00000','#ff0000','#ffc000','#ffff00','#92d050','#00b050','#00b0f0','#0070c0','#002060','#7030a0','#2b579a','#d83b01'];

export const TEMPLATES = [
  { id: 'blank', name: '空白文档', desc: '从一张白纸开始' },
  { id: 'welcome', name: '欢迎使用 Word', desc: '格式、表格、列表与提示' },
  { id: 'resume', name: '简历', desc: '简洁的单页简历' },
  { id: 'letter', name: '信函', desc: '正式中文信函版式' },
  { id: 'report', name: '报告', desc: '带标题层级与表格' },
  { id: 'invoice', name: '发票', desc: '明细表格与合计' },
  { id: 'meeting', name: '会议纪要', desc: '议题、结论与待办' },
];

const WELCOME_BODY = `<h1>欢迎使用 Office 2019 网页版</h1>
<p style="font-size:12pt;color:#595959;margin-bottom:14pt">这是 Word 的浏览器复刻：功能区、标尺、分页、样式、表格、图片、查找替换与打印都在这一个页面里。</p>
<div class="doc-callout"><b>从这里开始：</b>直接点击正文输入；用「开始」里的字体和段落工具排版；用「插入 → 表格」做一张表；按 <b>Ctrl+S</b> 保存到本机服务端。</div>
<h2>已经可以使用的功能</h2>
<ul>
<li><b>字符格式</b>：字体、字号、加粗、斜体、下划线、删除线、上标/下标、字体颜色、突出显示、清除格式。</li>
<li><b>段落格式</b>：项目符号、编号、缩进、对齐、行距、底纹与边框。</li>
<li><b>页面</b>：纸张大小、方向、页边距、分页符、页眉页脚、页码与打印预览。</li>
<li><b>插入</b>：表格、图片、链接、日期、文本框与水平线。</li>
<li><b>审阅</b>：字数统计、查找替换、批注、浏览器拼写检查。</li>
</ul>
<h2>一个示例表格</h2>
<table><thead><tr><th style="width:34%">应用</th><th>你能做什么</th><th style="width:18%">保存格式</th></tr></thead>
<tbody><tr><td>Word</td><td>写文档、排版、插入表格与图片</td><td>服务端 JSON / .doc</td></tr>
<tr><td>Excel</td><td>表格、公式、图表与 CSV</td><td>服务端 JSON / .csv</td></tr>
<tr><td>PowerPoint</td><td>幻灯片、形状、文本与放映</td><td>服务端 JSON</td></tr></tbody></table>
<h2>键盘快捷键</h2>
<p>Ctrl+S 保存 · Ctrl+B 加粗 · Ctrl+I 斜体 · Ctrl+U 下划线 · Ctrl+F 查找 · Ctrl+H 替换 · Ctrl+Enter 分页符 · Ctrl+P 打印。</p>
<blockquote>提示：这个网页不会把你的文档上传到 Microsoft 365；所有内容只写入本机 <server-host> 上的数据目录。</blockquote>`;

const RESUME_BODY = `<h1 style="font-size:24pt;color:#1f3864;margin-bottom:2pt">张 明</h1>
<p style="color:#595959;margin-bottom:14pt">产品工程师 · 北京 · zhangming@example.com · 138-0000-0000</p>
<h2>工作经历</h2>
<p><b>示例科技（2021 — 现在）</b>　高级产品工程师</p>
<ul><li>负责浏览器办公套件的产品设计与交付，覆盖文档、表格和演示三条产品线。</li><li>推动编辑器性能优化，将大文档的首屏时间缩短 40%。</li></ul>
<p><b>另一家公司（2018 — 2021）</b>　产品工程师</p>
<ul><li>从 0 到 1 搭建协作白板，服务 20 万注册用户。</li></ul>
<h2>教育</h2>
<p>示例大学 · 计算机科学与技术 · 本科（2014 — 2018）</p>
<h2>技能</h2>
<p>产品设计 · 数据分析 · HTML / CSS / JavaScript · 项目管理</p>`;

const LETTER_BODY = `<p style="text-align:right;color:#595959">2026 年 10 月 17 日</p>
<p><b>尊敬的王老师：</b></p>
<p>您好！感谢您一直以来对项目的关心和支持。现将近期的工作情况向您汇报如下。</p>
<p>我们已经完成浏览器办公套件的第一阶段建设，文档、表格与演示三个应用都可以在浏览器中直接使用。下一阶段将重点完善协作、导入导出与无障碍体验。</p>
<p>随信附上阶段性报告，敬请审阅。如有任何建议，欢迎随时与我联系。</p>
<p style="margin-top:28pt">此致</p><p>敬礼！</p>
<p style="margin-top:26pt;text-align:right">李明<br>2026 年 10 月 17 日</p>`;

const REPORT_BODY = `<h1>Office 2019 网页版 · 阶段报告</h1>
<p style="color:#595959">版本 2019.1.0 · 2026 年 10 月</p>
<h2>一、目标</h2><p>在浏览器里复刻 Office 2019 的界面与核心编辑体验，生产与开发双入口可用，文档保存在本机服务端。</p>
<h2>二、进展</h2><table><thead><tr><th>模块</th><th>状态</th><th>说明</th></tr></thead><tbody>
<tr><td>Word</td><td>可用</td><td>富文本、表格、图片、页眉页脚、查找替换</td></tr>
<tr><td>Excel</td><td>可用</td><td>公式、格式、图表、CSV</td></tr>
<tr><td>PowerPoint</td><td>可用</td><td>形状、文本、版式、放映</td></tr></tbody></table>
<h2>三、下一步</h2><ul><li>完善协作与版本历史。</li><li>导入/导出更多 Office 文件格式。</li><li>补充无障碍与键盘导航。</li></ul>`;

const INVOICE_BODY = `<h1 style="font-size:20pt;color:#1f3864">发票</h1>
<p style="color:#595959">发票号码：INV-2026-1017　·　开票日期：2026-10-17</p>
<h2>明细</h2><table><thead><tr><th>项目</th><th>数量</th><th>单价</th><th>金额</th></tr></thead><tbody>
<tr><td>Office 2019 网页版 · 标准服务</td><td>1</td><td>¥ 1,200.00</td><td>¥ 1,200.00</td></tr>
<tr><td>部署与培训</td><td>1</td><td>¥ 800.00</td><td>¥ 800.00</td></tr>
<tr><td colspan="3" style="text-align:right"><b>合计</b></td><td><b>¥ 2,000.00</b></td></tr></tbody></table>
<p style="color:#595959;margin-top:18pt">付款方式：银行转账　·　感谢您的支持！</p>`;

const MEETING_BODY = `<h1>会议纪要</h1><p style="color:#595959">日期：2026-10-17　主持人：李明　记录：王芳</p>
<h2>议题</h2><ol><li>确认 Office 2019 网页版的交付范围。</li><li>确定生产/开发双入口的上线时间。</li><li>讨论导入导出的下一步计划。</li></ol>
<h2>结论</h2><ul><li>第一阶段覆盖 Word、Excel、PowerPoint、OneNote、Outlook 五个应用。</li><li>两个入口同时上线，数据目录分离。</li><li>导入 DOCX/XLSX/PPTX 列入下一阶段。</li></ul>
<h2>待办</h2><table><thead><tr><th>事项</th><th>负责人</th><th>截止</th></tr></thead><tbody><tr><td>完成公网验收</td><td>infra</td><td>2026-10-17</td></tr><tr><td>补充文档页</td><td>docs</td><td>2026-10-18</td></tr></tbody></table>`;

function page(html = '') { return { body: html, header: '', footer: '' }; }

export function createPayload(templateId = 'blank') {
  const bodies = { blank: '', welcome: WELCOME_BODY, resume: RESUME_BODY, letter: LETTER_BODY, report: REPORT_BODY, invoice: INVOICE_BODY, meeting: MEETING_BODY };
  const nameMap = { blank: '文档1', welcome: '欢迎使用 Word', resume: '简历', letter: '信函', report: '阶段报告', invoice: '发票', meeting: '会议纪要' };
  return {
    schema: 1,
    pages: [page(bodies[templateId] == null ? '' : bodies[templateId])],
    page: { size: 'letter', orientation: 'portrait', margins: { top: 1, bottom: 1, left: 1, right: 1 }, header: '', footer: '', pageNumbers: true },
    view: 'page',
    zoom: 100,
    settings: { ruler: true, grid: false, spellcheck: true },
    template: templateId,
    createdName: nameMap[templateId] || '文档1'
  };
}

export class WordApp {
  constructor({ doc, config }) {
    this.doc = doc;
    this.config = config || {};
    this.payload = Object.assign(createPayload('blank'), doc.payload || {});
    if (!Array.isArray(this.payload.pages) || !this.payload.pages.length) this.payload.pages = [page('')];
    this.payload.pages = this.payload.pages.map(p => typeof p === 'string' ? page(p) : Object.assign(page(''), p));
    this.currentPage = 0;
    this.recentDocs = [];
    this.theme = localStorage.getItem('office2019.theme') || 'colorful';
    this.autosave = localStorage.getItem('office2019.autosave') !== '0';
    this.savedRange = null;
    this._save = debounce(() => this.save(true), 900);
    this._reflow = debounce(() => this.reflow(), 700);
    this._historyPush = debounce(() => this.pushHistory(), 800);
    this.history = [];
    this.historyIndex = -1;
  }

  mount(root) {
    this.tabs = buildTabs();
    this.shell = new Shell({
      kind: KIND, appLabel: APP_LABEL, docName: this.doc.name, tabs: this.tabs, app: this,
      onSave: () => this.save(false), onClose: () => this.close(),
      onCommand: (cmd, arg, el) => this.exec(cmd, arg, el), onZoom: (z) => this.setZoom(z),
      statusLeft: ''
    });
    this.workspace = this.shell.mount(root);
    this.shell.applyTheme(this.theme);
    this.workspace.classList.add('word-workspace');
    this.workspace.innerHTML = `
      <div class="word-ruler-row"><div class="word-ruler" id="word-ruler"></div></div>
      <div class="word-scroll" id="word-scroll" tabindex="0" role="region" aria-label="文档编辑区"><div class="word-doc" id="word-doc"></div></div>`;
    this.scrollEl = qs('#word-scroll', this.workspace);
    this.docEl = qs('#word-doc', this.workspace);
    this.rulerEl = qs('#word-ruler', this.workspace);
    this.render();
    this.bind();
    this.loadRecent();
    this.history = [this.snapshot()]; this.historyIndex = 0;
    this.shell.setZoom(this.payload.zoom || 100, true);
    this.applyZoom(this.payload.zoom || 100);
    touchRecent(this.doc);
  }

  snapshot() { return JSON.stringify({ pages: this.payload.pages, page: this.payload.page }); }
  pushHistory() {
    const s = this.snapshot();
    if (this.history[this.historyIndex] === s) return;
    this.history = this.history.slice(0, this.historyIndex + 1);
    this.history.push(s); this.historyIndex = this.history.length - 1;
    if (this.history.length > 60) { this.history.shift(); this.historyIndex--; }
  }

  pageMetrics() {
    const pg = this.payload.page || {};
    const a4 = pg.size === 'a4';
    let w = a4 ? 794 : 816, hgt = a4 ? 1123 : 1056;
    if (pg.orientation === 'landscape') [w, hgt] = [hgt, w];
    const m = pg.margins || { top: 1, bottom: 1, left: 1, right: 1 };
    return { w, h: hgt, mt: (m.top ?? 1) * 96, mb: (m.bottom ?? 1) * 96, ml: (m.left ?? 1) * 96, mr: (m.right ?? 1) * 96 };
  }

  render() {
    this.docEl.innerHTML = '';
    this.docEl.classList.toggle('word-read-mode', this.payload.view === 'read');
    const m = this.pageMetrics();
    this.docEl.style.zoom = (this.payload.zoom || 100) / 100;
    this.payload.pages.forEach((p, i) => {
      const pg = h('div', { class: 'word-page', dataset: { page: i }, style: 'width:' + m.w + 'px;height:' + m.h + 'px;padding:' + m.mt + 'px ' + m.mr + 'px ' + m.mb + 'px ' + m.ml + 'px' });
      const label = h('div', { class: 'page-label' }, '第 ' + (i + 1) + ' 页');
      const head = h('div', { class: 'page-header', style: 'top:' + Math.max(20, m.mt - 44) + 'px;left:' + m.ml + 'px;right:' + m.mr + 'px' }, this.payload.page.header || '');
      const body = h('div', { class: 'page-body', contenteditable: 'true', spellcheck: 'true', 'data-page': i, 'data-placeholder': i === 0 ? '开始键入…' : '' , style: 'height:' + (m.h - m.mt - m.mb) + 'px' });
      body.innerHTML = p.body || '';
      const foot = h('div', { class: 'page-footer', style: 'bottom:' + Math.max(18, m.mb - 40) + 'px;left:' + m.ml + 'px;right:' + m.mr + 'px' },
        h('span', {}, this.payload.page.footer || ''), this.payload.page.pageNumbers ? h('span', { class: 'page-num' }, String(i + 1)) : h('span', {}));
      const guide = h('div', { class: 'margin-guide', style: 'inset:' + m.mt + 'px ' + m.mr + 'px ' + m.mb + 'px ' + m.ml + 'px' });
      pg.append(label, head, guide, body, foot);
      this.docEl.appendChild(pg);
      body.addEventListener('input', () => this.onInput(i, body));
      body.addEventListener('beforeinput', (ev) => this.onBeforeInput(ev, body));
      body.addEventListener('keydown', (ev) => this.onEditorKey(ev, i, body));
      body.addEventListener('paste', (ev) => this.onPaste(ev, body));
      body.addEventListener('click', () => { this.currentPage = i; this.updateStatus(); });
    });
    this.renderRuler();
    this.shell.updateRibbonState(this.ribbonState());
    this.updateStatus();
    if (this.payload.settings && this.payload.settings.spellcheck === false) qsa('.page-body', this.docEl).forEach(b => b.spellcheck = false);
  }

  renderRuler() {
    if (!this.rulerEl) return;
    const m = this.pageMetrics();
    this.rulerEl.style.width = m.w + 'px';
    let html = '';
    for (let i = 0; i <= 8; i++) {
      const left = m.ml + (m.w - m.ml - m.mr) * i / 8;
      html += '<span class="rmark" style="left:' + left + 'px">' + i + '</span>';
    }
    for (let i = 0; i < 40; i++) {
      const left = m.ml + (m.w - m.ml - m.mr) * i / 40;
      html += '<span class="rmark tick" style="left:' + left + 'px"></span>';
    }
    this.rulerEl.innerHTML = html;
    this.rulerEl.parentElement.style.display = this.payload.settings && this.payload.settings.ruler === false ? 'none' : '';
  }

  bind() {
    this.selectionHandler = () => {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const node = sel.anchorNode;
      if (!node || !this.docEl.contains(node)) return;
      const pg = (node.nodeType === 1 ? node : node.parentElement).closest('.word-page');
      if (pg) this.currentPage = Number(pg.dataset.page);
      this.savedRange = sel.getRangeAt(0).cloneRange();
      this.updateStatus();
      this.shell.updateRibbonState(this.ribbonState());
    };
    document.addEventListener('selectionchange', this.selectionHandler);
    this.scrollHandler = () => {
      const pages = qsa('.word-page', this.docEl);
      let best = 0, bestDist = Infinity;
      const top = this.scrollEl.getBoundingClientRect().top;
      pages.forEach((p, i) => {
        const d = Math.abs(p.getBoundingClientRect().top - top - 30);
        if (d < bestDist) { bestDist = d; best = i; }
      });
      if (pages.length && best !== this.currentPage) { this.currentPage = best; this.updateStatus(); }
    };
    this.scrollEl.addEventListener('scroll', this.scrollHandler, { passive: true });
  }

  destroy() {
    document.removeEventListener('selectionchange', this.selectionHandler);
    this._save.cancel(); this._reflow.cancel(); this._historyPush.cancel();
    if (this.shell) this.shell.destroy();
  }

  editorForPage(index) { return qs('.page-body[data-page="' + index + '"]', this.docEl); }
  activeEditor() { return this.editorForPage(this.currentPage) || qs('.page-body', this.docEl); }

  restoreSelection() {
    const ed = this.activeEditor();
    if (!ed) return;
    ed.focus();
    if (this.savedRange) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(this.savedRange);
    }
  }

  exec(cmd, arg, el) {
    const ed = this.activeEditor();
    const run = (fn) => { this.restoreSelection(); fn(); this.afterEdit(); };
    switch (cmd) {
      case 'save': return this.save(false);
      case 'undo': return run(() => document.execCommand('undo'));
      case 'redo': return run(() => document.execCommand('redo'));
      case 'print': return this.print();
      case 'bold': return run(() => document.execCommand('bold'));
      case 'italic': return run(() => document.execCommand('italic'));
      case 'underline': return run(() => document.execCommand('underline'));
      case 'strike': return run(() => document.execCommand('strikeThrough'));
      case 'subscript': return run(() => this.toggleScript('sub'));
      case 'superscript': return run(() => this.toggleScript('sup'));
      case 'font-family': return run(() => { document.execCommand('fontName', false, arg); this.normalizeFonts(); });
      case 'font-size': return run(() => this.applyFontSize(arg));
      case 'grow-font': return run(() => this.growFont(1));
      case 'shrink-font': return run(() => this.growFont(-1));
      case 'font-color':
        if (!arg) { this.shell.palette(el || null, COLOR_GRID, (c) => this.exec('font-color', c)); return; }
        return run(() => document.execCommand('foreColor', false, arg));
      case 'highlight':
        if (!arg) { this.shell.palette(el || null, COLOR_GRID, (c) => this.exec('highlight', c)); return; }
        return run(() => document.execCommand('hiliteColor', false, arg));
      case 'clear-format': return run(() => { document.execCommand('removeFormat'); this.stripInline(); });
      case 'align-left': case 'align-center': case 'align-right': case 'align-justify':
        return run(() => document.execCommand(cmd.replace('align-', 'justify')));
      case 'bullets': return run(() => document.execCommand('insertUnorderedList'));
      case 'numbering': return run(() => document.execCommand('insertOrderedList'));
      case 'indent': return run(() => document.execCommand('indent'));
      case 'outdent': return run(() => document.execCommand('outdent'));
      case 'line-spacing': return this.lineSpacingMenu(el);
      case 'shading': return this.shadingMenu(el);
      case 'borders': return this.borderMenu(el);
      case 'style': case 'style-apply': return run(() => this.applyStyle(arg || 'p'));
      case 'style-menu': return this.styleMenu(el);
      case 'find': return this.openFindBar(false);
      case 'replace': return this.openFindBar(true);
      case 'select-all': return run(() => { const s = window.getSelection(); const r = document.createRange(); r.selectNodeContents(ed); s.removeAllRanges(); s.addRange(r); });
      case 'insert-table': return this.tableDialog();
      case 'insert-image': return this.insertImage();
      case 'insert-link': return this.insertLink();
      case 'insert-shape': return this.shapeMenu(el);
      case 'insert-textbox': return this.insertTextbox();
      case 'insert-date': return run(() => document.execCommand('insertText', false, fmtDate(new Date().toISOString())));
      case 'insert-hr': return run(() => document.execCommand('insertHorizontalRule'));
      case 'page-break': return this.addPage(true);
      case 'blank-page': return this.addPage(false);
      case 'header': return this.headerFooterDialog('header');
      case 'footer': return this.headerFooterDialog('footer');
      case 'page-number': return this.togglePageNumbers();
      case 'comment': return this.addComment();
      case 'word-count': return this.wordCountDialog();
      case 'spell': return this.spellDialog();
      case 'zoom-in': return this.setZoom((this.payload.zoom || 100) + 10);
      case 'zoom-out': return this.setZoom((this.payload.zoom || 100) - 10);
      case 'zoom-reset': return this.setZoom(100);
      case 'zoom-page-width': return this.setZoom(100);
      case 'view-page': return this.setView('page');
      case 'view-read': return this.setView('read');
      case 'view-web': return this.setView('web');
      case 'view-ruler': return this.toggleRuler();
      case 'view-nav': return this.toggleNav();
      case 'options': return this.shell.openBackstage('options');
      case 'account': return this.shell.openBackstage('account');
      case 'help': return this.shell.help();
      case 'select-object': return this.shell.menu(el, [{ label: '选择全部', action: () => this.exec('select-all') }, { label: '选择格式相似的文本', action: () => this.shell.toast('此命令尚未实现') }]);
      case 'paste-menu': return this.shell.menu(el, [{ label: '保留源格式', action: () => this.exec('paste') }, { label: '合并格式', action: () => this.exec('paste') }, { label: '只保留文本', action: () => this.exec('paste-text') }]);
      case 'paste': return this.shell.toast('请使用 Ctrl+V 粘贴；浏览器不允许脚本直接读取剪贴板。');
      case 'paste-text': return this.shell.toast('请使用 Ctrl+Shift+V 粘贴为纯文本。');
      case 'cut': return run(() => document.execCommand('cut'));
      case 'copy': return run(() => document.execCommand('copy'));
      case 'cover': return this.shell.toast('封面库尚未实现；可以使用「插入 → 空白页」和标题样式。');
      case 'theme': return this.themeDialog();
      case 'watermark': return this.watermarkDialog();
      case 'columns': return this.shell.toast('分栏尚未实现（保真度台账 missing）。');
      case 'toc': return this.insertToc();
      case 'footnote': return this.insertFootnote('footnote');
      case 'endnote': return this.insertFootnote('endnote');
      case 'merge': return this.mailMerge();
      case 'symbol': return this.insertSymbol();
      case 'equation': return this.insertEquation();
      case 'smartart': return this.insertSmartArt();
      case 'chart': return this.insertChart();
      case 'track': return this.toggleTrack();
      case 'accept': return this.acceptRevisions('accept');
      case 'reject': return this.acceptRevisions('reject');
      case 'compare': return this.shell.toast('比较功能尚未实现（台账 missing）');
      default: return this.shell.toast('「' + cmd + '」尚未实现（已登记在保真度台账）。');
    }
  }

  afterEdit() {
    this._save(); this._reflow(); this._historyPush();
    this.shell.updateRibbonState(this.ribbonState());
    this.updateStatus();
  }

  syncFromDom() {
    const bodies = qsa('.page-body', this.docEl);
    bodies.forEach((b, i) => { if (this.payload.pages[i]) this.payload.pages[i].body = b.innerHTML; });
  }

  reflow() {
    if (!this.docEl) return;
    const editors = qsa('.page-body', this.docEl);
    for (let i = 0; i < editors.length; i++) {
      const body = editors[i];
      let guard = 0;
      while (body.scrollHeight > body.clientHeight + 6 && body.children.length > 1 && guard++ < 30) {
        const last = body.lastElementChild;
        const next = editors[i + 1];
        if (!next) {
          this.payload.pages.push(page(''));
          this.render();
          return;
        }
        next.insertBefore(last, next.firstChild);
        this.payload.pages[i].body = body.innerHTML;
        this.payload.pages[i + 1].body = next.innerHTML;
      }
    }
  }

  onInput(index, body) {
    this.payload.pages[index].body = body.innerHTML;
    this.afterEdit();
  }

  onBeforeInput(ev, body) {
    if (!(this.payload.settings && this.payload.settings.trackChanges)) return;
    if (ev.isComposing) return;
    if (ev.inputType === 'insertText' && ev.data) {
      ev.preventDefault();
      this.restoreSelection();
      document.execCommand('insertHTML', false, '<ins class="revision" data-author="本地用户">' + esc(ev.data) + '</ins>');
      this.afterEdit();
      return;
    }
    if (ev.inputType === 'deleteContentBackward' || ev.inputType === 'deleteContentForward') {
      ev.preventDefault();
      this.markRevisionDelete(ev.inputType);
    }
  }

  markRevisionDelete(inputType) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (!range.collapsed) {
      const frag = range.extractContents();
      const del = document.createElement('del'); del.className = 'revision'; del.setAttribute('data-author', '本地用户'); del.appendChild(frag);
      range.insertNode(del);
      const r = document.createRange(); r.setStartAfter(del); r.collapse(true); sel.removeAllRanges(); sel.addRange(r);
      this.afterEdit();
      return;
    }
    const node = range.startContainer;
    if (node.nodeType !== 3) return;
    const off = range.startOffset;
    if (inputType === 'deleteContentBackward') {
      if (off <= 0) return;
      range.setStart(node, off - 1); range.setEnd(node, off);
    } else {
      if (off >= node.nodeValue.length) return;
      range.setEnd(node, off + 1);
    }
    const del = document.createElement('del'); del.className = 'revision'; del.setAttribute('data-author', '本地用户');
    try { range.surroundContents(del); } catch (_) { return; }
    const r = document.createRange(); r.setStartAfter(del); r.collapse(true); sel.removeAllRanges(); sel.addRange(r);
    this.afterEdit();
  }

  toggleTrack() {
    this.payload.settings = this.payload.settings || {};
    this.payload.settings.trackChanges = !this.payload.settings.trackChanges;
    this._save();
    this.shell.toast(this.payload.settings.trackChanges ? '修订模式已开启：插入/删除会以 ins/del 标记' : '修订模式已关闭');
    this.shell.updateRibbonState(this.ribbonState());
  }

  acceptRevisions(mode) {
    this.syncFromDom();
    let n = 0;
    for (const p of this.payload.pages) {
      const div = document.createElement('div'); div.innerHTML = p.body || '';
      div.querySelectorAll('ins.revision, del.revision').forEach(el => {
        n++;
        const isIns = el.tagName === 'INS';
        const keep = (mode === 'accept' && isIns) || (mode === 'reject' && !isIns);
        if (keep) el.replaceWith(...el.childNodes); else el.remove();
      });
      p.body = div.innerHTML;
    }
    this.render(); this.afterEdit();
    this.shell.toast((mode === 'accept' ? '已接受' : '已拒绝') + ' ' + n + ' 处修订');
  }

  revisionCount() {
    let n = 0;
    for (const p of this.payload.pages) {
      const d = document.createElement('div'); d.innerHTML = p.body || '';
      n += d.querySelectorAll('ins.revision, del.revision').length;
    }
    return n;
  }

  onEditorKey(ev, index, body) {
    if (ev.key === 'Tab' && !ev.shiftKey) {
      if (body.contains(document.activeElement) && !this.inTable()) {
        ev.preventDefault(); document.execCommand('insertText', false, '    ');
      }
    }
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault(); this.addPage(true);
    }
  }

  onPaste(ev, body) {
    const html = ev.clipboardData && ev.clipboardData.getData('text/html');
    const text = ev.clipboardData && ev.clipboardData.getData('text/plain');
    if (html) {
      ev.preventDefault();
      const clean = safeHtml(html);
      document.execCommand('insertHTML', false, clean);
      setTimeout(() => this.onInput(this.currentPage, body), 0);
    } else if (text) {
      ev.preventDefault();
      document.execCommand('insertText', false, text);
      setTimeout(() => this.onInput(this.currentPage, body), 0);
    }
  }

  inTable() {
    const sel = window.getSelection();
    return !!(sel && sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement).closest('table'));
  }

  toggleScript(kind) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    const tag = kind === 'sub' ? 'sub' : 'sup';
    const existing = (range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement).closest(tag);
    if (existing) {
      const parent = existing.parentNode;
      while (existing.firstChild) parent.insertBefore(existing.firstChild, existing);
      parent.removeChild(existing);
      return;
    }
    const node = document.createElement(tag);
    try { range.surroundContents(node); } catch (_) { document.execCommand('insertHTML', false, '<' + tag + '>' + esc(sel.toString()) + '</' + tag + '>'); }
  }

  applyFontSize(size) {
    const pt = String(size).replace('pt', '');
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    if (sel.isCollapsed) {
      document.execCommand('fontSize', false, '7');
      const fonts = qsa('font[size="7"]', this.activeEditor());
      fonts.forEach(f => { f.removeAttribute('size'); f.style.fontSize = pt + 'pt'; });
      return;
    }
    const range = sel.getRangeAt(0);
    const span = document.createElement('span');
    span.style.fontSize = pt + 'pt';
    try { range.surroundContents(span); } catch (_) {
      const frag = range.extractContents();
      span.appendChild(frag); range.insertNode(span);
    }
    sel.removeAllRanges();
    const r = document.createRange(); r.selectNodeContents(span); sel.addRange(r);
  }

  growFont(dir) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    let node = sel.anchorNode;
    if (!node) return;
    if (node.nodeType === 3) node = node.parentElement;
    const cur = parseFloat(getComputedStyle(node).fontSize) || 14.67;
    const next = Math.max(8, Math.min(72, cur / 1.333 + dir * 2));
    this.applyFontSize(next.toFixed(1));
  }

  normalizeFonts() {
    qsa('font[face]', this.activeEditor()).forEach(f => { f.style.fontFamily = f.getAttribute('face'); f.removeAttribute('face'); });
  }
  stripInline() {
    qsa('span[style]', this.activeEditor()).forEach(s => {
      if (!s.getAttribute('style').trim()) { s.replaceWith(...s.childNodes); }
    });
  }

  applyStyle(tag) {
    this.restoreSelection();
    document.execCommand('formatBlock', false, tag);
    this.shell.updateRibbonState(this.ribbonState());
  }

  styleMenu(anchor) {
    const items = [['正文', 'p'], ['标题 1', 'h1'], ['标题 2', 'h2'], ['标题 3', 'h3'], ['引用', 'blockquote']];
    this.shell.menu(anchor, items.map(([label, tag]) => ({ label, action: () => this.exec('style', tag) })));
  }

  lineSpacingMenu(anchor) {
    const items = [['1.0', '1'], ['1.15', '1.15'], ['1.5', '1.5'], ['2.0', '2'], ['2.5', '2.5'], ['3.0', '3']];
    this.shell.menu(anchor, items.map(([label, v]) => ({ label: label + ' 倍行距', action: () => this.setBlockStyle('lineHeight', v) })));
  }

  setBlockStyle(prop, value) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    let node = sel.anchorNode;
    if (node.nodeType === 3) node = node.parentElement;
    let block = node.closest('p,li,h1,h2,h3,blockquote,div');
    if (!block) block = this.activeEditor();
    block.style[prop] = value;
    this.afterEdit();
  }

  shadingMenu(anchor) {
    this.shell.palette(anchor, ['#fff2a8', '#dff6dd', '#deecf9', '#fde7e9', '#f3f2f1', '#e1dfdd', '#c7e0f4', '#ffd966', '#a9d08e', '#f4b183'], (c) => {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      const span = document.createElement('span');
      span.style.backgroundColor = c;
      try { range.surroundContents(span); } catch (_) { document.execCommand('hiliteColor', false, c); }
      this.afterEdit();
    });
  }

  borderMenu(anchor) {
    const items = [
      ['外侧框线', '1px solid #7f7f7f'], ['所有框线', '1px solid #7f7f7f'], ['粗外侧框线', '2px solid #000'], ['无框线', 'none']
    ];
    this.shell.menu(anchor, items.map(([label, v]) => ({ label, action: () => {
      const sel = window.getSelection(); if (!sel || !sel.rangeCount) return;
      let node = sel.anchorNode; if (node.nodeType === 3) node = node.parentElement;
      const block = node.closest('p,td,div') || this.activeEditor();
      block.style.border = v; this.afterEdit();
    } })));
  }

  insertImage() {
    const ctrl = this.shell.dialog({
      title: '插入图片', wide: false,
      body: '<div class="field"><label>选择图片</label><div class="grow"><input type="file" id="word-img-file" accept="image/png,image/jpeg,image/webp,image/gif"></div></div>' +
        '<p class="hint">图片会嵌入文档（上限 6 MB）；不会上传到第三方。</p>',
      footer: [{ label: '取消' }, { label: '插入', primary: true, action: async (d) => {
        const file = qs('#word-img-file', d.el).files[0];
        if (!file) return false;
        if (file.size > 6 * 1024 * 1024) { this.shell.toast('图片超过 6 MB 上限', 'error'); return false; }
        const dataUrl = await fileToDataUrl(file);
        this.restoreSelection();
        document.execCommand('insertHTML', false, '<img src="' + dataUrl + '" alt="' + esc(file.name) + '" style="max-width:100%;height:auto">');
        this.afterEdit(); this.shell.toast('已插入图片');
      } }]
    });
  }

  insertLink() {
    this.shell.prompt('输入链接地址（https://…）', 'https://', '插入链接').then((url) => {
      if (!url) return;
      if (!/^https?:\/\//i.test(url)) { this.shell.toast('只支持 http(s) 链接', 'error'); return; }
      this.restoreSelection();
      document.execCommand('createLink', false, url);
      this.afterEdit();
    });
  }

  insertTextbox() {
    const txt = window.prompt('文本框内容', '在此输入文本');
    if (txt == null) return;
    this.restoreSelection();
    document.execCommand('insertHTML', false, '<div style="border:1px solid #8a8886;padding:8pt;margin:8pt 0;min-height:48pt">' + esc(txt) + '</div>');
    this.afterEdit();
  }

  shapeMenu(anchor) {
    const shapes = [['矩形', '<div style="width:120px;height:60px;background:#2b579a;margin:8pt 0"></div>'], ['圆角矩形', '<div style="width:120px;height:60px;background:#deecf9;border:1px solid #2b579a;border-radius:8px;margin:8pt 0"></div>'], ['圆形', '<div style="width:80px;height:80px;border-radius:50%;background:#d83b01;margin:8pt 0"></div>'], ['横线', '<hr style="border:0;border-top:2px solid #2b579a;margin:10pt 0">']];
    this.shell.menu(anchor, shapes.map(([label, html]) => ({ label, action: () => { this.restoreSelection(); document.execCommand('insertHTML', false, html); this.afterEdit(); } })));
  }

  tableDialog() {
    const ctrl = this.shell.dialog({
      title: '插入表格', narrow: true,
      body: '<div class="field"><label>列数</label><div class="grow"><input class="office-input" id="tbl-cols" type="number" min="1" max="12" value="3"></div></div>' +
        '<div class="field"><label>行数</label><div class="grow"><input class="office-input" id="tbl-rows" type="number" min="1" max="50" value="3"></div></div>' +
        '<label class="check"><input type="checkbox" id="tbl-head" checked> 首行为标题行</label>',
      footer: [{ label: '取消' }, { label: '确定', primary: true, action: (d) => {
        const cols = clamp(Number(qs('#tbl-cols', d.el).value) || 3, 1, 12);
        const rows = clamp(Number(qs('#tbl-rows', d.el).value) || 3, 1, 50);
        const head = qs('#tbl-head', d.el).checked;
        let html = '<table><tbody>';
        for (let r = 0; r < rows; r++) {
          html += '<tr>';
          for (let c = 0; c < cols; c++) html += (head && r === 0) ? '<th>列 ' + (c + 1) + '</th>' : '<td>&nbsp;</td>';
          html += '</tr>';
        }
        html += '</tbody></table>';
        this.restoreSelection();
        document.execCommand('insertHTML', false, html);
        this.afterEdit();
      } }]
    });
  }

  addPage(withBreak = true) {
    this.syncFromDom();
    const pos = this.currentPage + 1;
    this.payload.pages.splice(pos, 0, page(''));
    this.render();
    this.currentPage = pos;
    const ed = this.editorForPage(pos);
    if (ed) { ed.focus(); }
    this.scrollToPage(pos);
    this.afterEdit();
    this.shell.toast(withBreak ? '已插入分页符' : '已插入空白页');
  }

  scrollToPage(i) {
    const pg = qs('.word-page[data-page="' + i + '"]', this.docEl);
    if (pg) pg.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  headerFooterDialog(which) {
    this.syncFromDom();
    const cur = this.payload.page[which] || '';
    const ctrl = this.shell.dialog({
      title: which === 'header' ? '编辑页眉' : '编辑页脚', narrow: false,
      body: '<div class="field"><label>' + (which === 'header' ? '页眉' : '页脚') + '文字</label><div class="grow"><input class="office-input" id="hf-text" style="width:100%" value="' + esc(cur) + '"></div></div>' +
        '<p class="hint">应用到当前文档的所有页面。</p>',
      footer: [{ label: '取消' }, { label: '应用到全部', primary: true, action: (d) => {
        this.payload.page[which] = qs('#hf-text', d.el).value;
        this.render(); this.afterEdit();
      } }]
    });
  }

  togglePageNumbers() {
    this.payload.page.pageNumbers = !this.payload.page.pageNumbers;
    this.render(); this.afterEdit();
    this.shell.toast(this.payload.page.pageNumbers ? '已显示页码' : '已隐藏页码');
  }

  insertSymbol() {
    if (!this.savedRange) { const ed = this.activeEditor(); if (ed) { const rr = document.createRange(); rr.selectNodeContents(ed); rr.collapse(false); this.savedRange = rr; } }
    const syms = ['©','®','™','€','£','¥','×','÷','±','≤','≥','≠','→','←','↑','↓','α','β','γ','π','Ω','✓','★','•','§','¶','°','µ','∞','≈'];
    const body = document.createElement('div');
    body.innerHTML = '<div style="display:grid;grid-template-columns:repeat(10,1fr);gap:6px">' + syms.map(s => '<button class="btn sym-btn" data-sym="' + s + '" style="font-size:18px;padding:8px 0">' + s + '</button>').join('') + '</div>';
    const dialog = this.shell.dialog({ title: '符号', wide: false, body, footer: [{ label: '关闭' }] });
    body.querySelectorAll('[data-sym]').forEach(b => b.onclick = () => {
      const ed = this.activeEditor();
      if (!ed) return;
      ed.focus();
      const sel = window.getSelection();
      let range = this.savedRange;
      if (!range || !ed.contains(range.startContainer)) {
        range = document.createRange(); range.selectNodeContents(ed); range.collapse(false);
      }
      range.deleteContents();
      const node = document.createElement('span'); node.className = 'symbol'; node.textContent = b.dataset.sym;
      range.insertNode(node);
      range.setStartAfter(node); range.collapse(true);
      sel.removeAllRanges(); sel.addRange(range); this.savedRange = range.cloneRange();
      this.afterEdit();
      if (dialog && dialog.close) dialog.close();
    });
  }

  insertEquation() {
    this.shell.prompt('公式（线性文本，例如 E = mc²）', '', '插入公式').then((text) => {
      if (!text) return;
      this.restoreSelection(); document.execCommand('insertHTML', false, '<div class="equation">' + esc(text) + '</div><p><br></p>'); this.afterEdit();
    });
  }

  insertSmartArt() {
    this.shell.prompt('SmartArt 项目（用逗号分隔）', '想法, 设计, 交付', '插入 SmartArt').then((text) => {
      if (!text) return;
      const items = text.split(',').map(x => x.trim()).filter(Boolean);
      const colors = ['#2b579a', '#217346', '#b7472a', '#7030a0'];
      const html = '<div class="word-smartart">' + items.map((it, i) => '<span style="background:' + colors[i % colors.length] + '">' + esc(it) + '</span>' + (i < items.length - 1 ? '<b>›</b>' : '')).join('') + '</div><p><br></p>';
      this.restoreSelection(); document.execCommand('insertHTML', false, html); this.afterEdit();
    });
  }

  insertChart() {
    this.shell.prompt('柱形图数值（用逗号分隔）', '120, 240, 180, 300', '插入图表').then((text) => {
      if (!text) return;
      const vals = text.split(',').map(x => Number(x.trim())).filter(x => Number.isFinite(x));
      if (!vals.length) return;
      const max = Math.max(...vals, 1); const W = 520, H = 220, bw = Math.min(56, (W - 60) / vals.length - 10);
      let bars = '';
      vals.forEach((v, i) => { const h = Math.max(4, (v / max) * 150); const x = 40 + i * ((W - 60) / vals.length); bars += '<rect x="' + x + '" y="' + (175 - h) + '" width="' + bw + '" height="' + h + '" fill="#2b579a"/><text x="' + (x + bw / 2) + '" y="195" font-size="11" text-anchor="middle" fill="#605e5c">' + v + '</text>'; });
      this.restoreSelection(); document.execCommand('insertHTML', false, '<div class="word-chart"><svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="220"><line x1="30" y1="175" x2="' + (W - 10) + '" y2="175" stroke="#c8c6c4"/>' + bars + '</svg></div><p><br></p>'); this.afterEdit();
    });
  }

  insertToc() {
    this.syncFromDom();
    const entries = [];
    this.payload.pages.forEach((p, pi) => {
      const div = document.createElement('div'); div.innerHTML = p.body || '';
      div.querySelectorAll('h1,h2,h3').forEach(h => entries.push({ level: Number(h.tagName.slice(1)), text: h.textContent.trim(), page: pi + 1 }));
    });
    if (!entries.length) { this.shell.toast('文档里没有标题（标题 1/2/3）', 'warn'); return; }
    const html = '<div class="toc" data-toc="1"><p><b>目录</b></p>' + entries.map(e => '<div class="toc-item toc-l' + e.level + '"><span>' + esc(e.text) + '</span><span>' + e.page + '</span></div>').join('') + '</div><p><br></p>';
    this.restoreSelection();
    document.execCommand('insertHTML', false, html);
    this.afterEdit();
    this.shell.toast('已插入目录（共 ' + entries.length + ' 项）');
  }

  insertFootnote(kind = 'footnote') {
    this.syncFromDom();
    const label = kind === 'endnote' ? '尾注' : '脚注';
    this.shell.prompt(label + '内容', '', '插入' + label).then((note) => {
      if (!note) return;
      const body = this.activeEditor();
      if (!body) return;
      const n = this.docEl.querySelectorAll('.footnote-ref').length + 1;
      this.restoreSelection();
      document.execCommand('insertHTML', false, '<sup class="footnote-ref">' + n + '</sup>');
      let box = body.querySelector('.footnotes');
      if (!box) { box = document.createElement('div'); box.className = 'footnotes'; body.appendChild(box); }
      box.insertAdjacentHTML('beforeend', '<p><sup>' + n + '</sup> ' + esc(note) + '</p>');
      this.afterEdit();
      this.shell.toast('已插入' + label);
    });
  }

  mailMerge() {
    const input = h('input', { type: 'file', accept: '.csv,text/csv' });
    this.shell.dialog({
      title: '邮件合并', wide: false,
      body: h('div', {}, h('p', { style: 'margin:0 0 10px' }, '选择 CSV（第一行为字段名）。文档里的 «字段» 或 {{字段}} 会被逐行替换，每行生成一页。'), input),
      footer: [{ label: '取消' }, { label: '合并', primary: true, action: async () => {
        const file = input.files[0]; if (!file) return false;
        const text = await file.text();
        const rows = parseCsv(text);
        if (rows.length < 2) { this.shell.toast('CSV 至少需要表头和一行数据', 'warn'); return false; }
        const headers = rows[0];
        const outPages = [];
        for (const row of rows.slice(1, 201)) {
          const values = {}; headers.forEach((h, i) => values[h.trim()] = (row[i] || '').trim());
          for (const p of this.payload.pages) {
            let body = p.body || '';
            for (const [k, v] of Object.entries(values)) {
              body = body.split('«' + k + '»').join(esc(v)).split('{{' + k + '}}').join(esc(v));
            }
            outPages.push(page(body));
          }
        }
        this.payload.pages = outPages;
        this.render(); this.afterEdit();
        this.shell.toast('邮件合并完成：' + outPages.length + ' 页');
      } }]
    });
  }

  addComment() {
    const sel = window.getSelection();
    const text = sel ? sel.toString() : '';
    if (!text) { this.shell.toast('先选中要批注的文字', 'warn'); return; }
    this.shell.prompt('批注内容', '', '新建批注').then((note) => {
      if (!note) return;
      const span = document.createElement('span');
      span.className = 'word-comment'; span.dataset.comment = note;
      try { sel.getRangeAt(0).surroundContents(span); } catch (_) { this.shell.toast('所选内容跨多个格式块，暂时无法批注', 'warn'); return; }
      this.afterEdit(); this.shell.toast('已添加批注');
    });
  }

  wordCount() {
    const text = this.payload.pages.map(p => stripHtml(p.body)).join('\n');
    const cn = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
    const en = (text.replace(/[\u4e00-\u9fa5]/g, ' ').match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length;
    const chars = text.replace(/\s/g, '').length;
    return { cn, en, words: cn + en, chars, pages: this.payload.pages.length };
  }

  wordCountDialog() {
    const c = this.wordCount();
    this.shell.dialog({
      title: '字数统计', narrow: true,
      body: '<table style="width:100%;font-size:12px;border-collapse:collapse">' +
        '<tr><td style="padding:5px 0">页数</td><td style="text-align:right">' + c.pages + '</td></tr>' +
        '<tr><td style="padding:5px 0">字数</td><td style="text-align:right">' + c.words + '</td></tr>' +
        '<tr><td style="padding:5px 0">中文字符</td><td style="text-align:right">' + c.cn + '</td></tr>' +
        '<tr><td style="padding:5px 0">英文单词</td><td style="text-align:right">' + c.en + '</td></tr>' +
        '<tr><td style="padding:5px 0">字符数（不计空格）</td><td style="text-align:right">' + c.chars + '</td></tr></table>',
      footer: [{ label: '关闭', primary: true }]
    });
  }

  spellDialog() {
    const on = !(this.payload.settings && this.payload.settings.spellcheck === false);
    this.shell.dialog({
      title: '拼写检查', narrow: true,
      body: '<p>Word 网页版使用浏览器原生拼写检查（红色波浪线）。它不会联网，也不会把文本发到第三方。</p>' +
        '<label class="check"><input type="checkbox" id="spell-on" ' + (on ? 'checked' : '') + '> 启用浏览器拼写检查</label>',
      footer: [{ label: '取消' }, { label: '确定', primary: true, action: (d) => {
        this.payload.settings.spellcheck = qs('#spell-on', d.el).checked;
        qsa('.page-body', this.docEl).forEach(b => b.spellcheck = this.payload.settings.spellcheck);
        this.afterEdit();
      } }]
    });
  }

  openFindBar(replaceMode) {
    if (this.findBar) { this.findBar.remove(); this.findBar = null; }
    const bar = h('div', { class: 'word-findbar' });
    bar.innerHTML = '<div class="row"><input id="find-q" placeholder="查找内容"><span class="cnt" id="find-count">0/0</span><button class="close" title="关闭">' + icon('close', 13) + '</button></div>' +
      '<div class="row"><input id="find-r" placeholder="替换为"><button class="btn btn-sm" id="find-replace">替换</button><button class="btn btn-sm" id="find-all">全部替换</button></div>' +
      '<div class="row"><button class="btn btn-sm" id="find-prev">上一个</button><button class="btn btn-sm" id="find-next">下一个</button><label class="check" style="margin-left:auto"><input type="checkbox" id="find-case"> 区分大小写</label></div>';
    this.workspace.appendChild(bar);
    this.findBar = bar;
    const q = qs('#find-q', bar), r = qs('#find-r', bar);
    const count = () => {
      const text = this.payload.pages.map(p => stripHtml(p.body)).join('\n');
      const needle = q.value;
      const n = needle ? (text.toLowerCase().split(needle.toLowerCase()).length - 1) : 0;
      qs('#find-count', bar).textContent = (needle ? n : 0) + ' 处';
    };
    q.addEventListener('input', count);
    qs('.close', bar).addEventListener('click', () => { bar.remove(); this.findBar = null; });
    qs('#find-next', bar).addEventListener('click', () => this.findNext(q.value, 1));
    qs('#find-prev', bar).addEventListener('click', () => this.findNext(q.value, -1));
    qs('#find-replace', bar).addEventListener('click', () => { this.replaceText(q.value, r.value, false); count(); });
    qs('#find-all', bar).addEventListener('click', () => { this.replaceText(q.value, r.value, true); count(); });
    q.focus();
    if (replaceMode) r.focus();
  }

  findNext(needle, dir) {
    if (!needle) return;
    const found = window.find(needle, false, false, true, false, false, false);
    if (!found) this.shell.toast('没有找到「' + needle + '」', 'warn');
  }

  replaceText(from, to, all) {
    if (!from) return;
    let n = 0;
    for (const p of this.payload.pages) {
      const div = document.createElement('div'); div.innerHTML = p.body;
      const walk = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walk.nextNode()) nodes.push(walk.currentNode);
      for (const node of nodes) {
        if (node.nodeValue.includes(from)) {
          if (!all) {
            node.nodeValue = node.nodeValue.replace(from, to); n++; break;
          } else {
            const parts = node.nodeValue.split(from);
            n += parts.length - 1;
            node.nodeValue = parts.join(to);
          }
        }
      }
      p.body = div.innerHTML;
      if (!all && n) break;
    }
    if (n) { this.render(); this.afterEdit(); this.shell.toast('已替换 ' + n + ' 处'); }
    else this.shell.toast('没有找到「' + from + '」', 'warn');
  }

  setView(view) {
    this.payload.view = view;
    this.workspace.classList.toggle('word-read-mode', view === 'read');
    this.docEl.classList.toggle('word-read-mode', view === 'read');
    this.afterEdit();
  }

  toggleRuler() {
    this.payload.settings.ruler = !(this.payload.settings.ruler !== false);
    this.renderRuler(); this.afterEdit();
  }

  toggleNav() {
    let pane = qs('.word-navpane', this.workspace);
    if (pane) { pane.remove(); return; }
    pane = h('div', { class: 'word-navpane' });
    pane.innerHTML = '<h4>导航</h4><div id="nav-outline"></div>';
    this.workspace.insertBefore(pane, this.workspace.firstChild);
    const out = qs('#nav-outline', pane);
    const heads = [];
    this.payload.pages.forEach((p, pi) => {
      const div = document.createElement('div'); div.innerHTML = p.body;
      div.querySelectorAll('h1,h2,h3').forEach(h => heads.push({ tag: h.tagName, text: h.textContent, page: pi }));
    });
    out.innerHTML = heads.map(h => '<div class="nav-item ' + h.tag.toLowerCase() + '" data-page="' + h.page + '">' + esc(h.text) + '</div>').join('') || '<p class="muted">没有标题。</p>';
    out.addEventListener('click', (ev) => { const it = ev.target.closest('[data-page]'); if (it) this.scrollToPage(Number(it.dataset.page)); });
  }

  setZoom(value, silent = false) {
    this.payload.zoom = clamp(Number(value) || 100, 50, 200);
    this.applyZoom(this.payload.zoom);
    this.shell.setZoom(this.payload.zoom, true);
    if (!silent) { this._save(); }
  }
  applyZoom(z) { if (this.docEl) this.docEl.style.zoom = z / 100; }

  updateStatus() {
    if (!this.shell) return;
    const c = this.wordCount();
    const rev = this.revisionCount();
    this.shell.setStatusLeft('<span class="st-item">第 ' + (this.currentPage + 1) + ' 页，共 ' + this.payload.pages.length + ' 页</span><span class="st-sep"></span><span class="st-item">' + c.words + ' 个字</span><span class="st-sep"></span><span class="st-item">中文(中国)</span>' + (rev ? '<span class="st-sep"></span><span class="st-item">修订 ' + rev + ' 处</span>' : ''));
  }

  ribbonState() {
    const s = {};
    try {
      s.bold = document.queryCommandState('bold');
      s.italic = document.queryCommandState('italic');
      s.underline = document.queryCommandState('underline');
      s.strike = document.queryCommandState('strikeThrough');
      s.bullets = document.queryCommandState('insertUnorderedList');
      s.numbering = document.queryCommandState('insertOrderedList');
      s['align-left'] = document.queryCommandState('justifyLeft');
      s['align-center'] = document.queryCommandState('justifyCenter');
      s['align-right'] = document.queryCommandState('justifyRight');
      s['align-justify'] = document.queryCommandState('justifyFull');
      s.track = !!(this.payload.settings && this.payload.settings.trackChanges);
    } catch (_) {}
    return s;
  }

  async loadRecent() {
    try {
      const res = await listDocuments(KIND);
      this.recentDocs = (res.documents || []).filter(d => d.id !== this.doc.id);
      this.shell.recentDocs = this.recentDocs;
    } catch (_) { this.recentDocs = []; }
  }

  async save(silent = false) {
    this.shell.setSaveState('saving');
    this.payload.pages = qsa('.page-body', this.docEl).map((b, i) => ({ body: b.innerHTML, header: this.payload.pages[i] ? this.payload.pages[i].header : '', footer: this.payload.pages[i] ? this.payload.pages[i].footer : '' }));
    try {
      const res = await updateDocument(this.doc.id, { name: this.doc.name, payload: this.payload });
      this.doc = res.document || this.doc;
      this.shell.setSaveState('saved');
      if (!silent) this.shell.toast('已保存到本机服务端');
      return true;
    } catch (err) {
      this.shell.setSaveState('error', '保存失败：' + err.message);
      if (!silent) this.shell.toast('保存失败：' + err.message, 'error');
      return false;
    }
  }

  async saveAs() {
    const name = await this.shell.prompt('文档名称', this.doc.name, '另存为');
    if (!name) return;
    try {
      const res = await createDocument(KIND, name, this.payload);
      this.doc = res.document;
      touchRecent(this.doc);
      this.shell.setDocName(this.doc.name);
      location.hash = '#/word/' + this.doc.id;
      this.shell.toast('已另存为「' + name + '」');
    } catch (err) { this.shell.toast('另存为失败：' + err.message, 'error'); }
  }

  async close() {
    const ok = await this.save(true);
    if (!ok) { const leave = await this.shell.confirm('文档没有保存成功，仍要关闭吗？'); if (!leave) return; }
    location.hash = '#/';
  }

  async newFromTemplate(id) {
    const tpl = TEMPLATES.find(t => t.id === id) || TEMPLATES[0];
    const payload = createPayload(tpl.id);
    try {
      const res = await createDocument(KIND, tpl.id === 'blank' ? '文档1' : tpl.name, payload);
      touchRecent(res.document);
      location.hash = '#/word/' + res.document.id;
    } catch (err) { this.shell.toast('新建失败：' + err.message, 'error'); }
  }

  async openDoc(id) {
    if (!id) {
      const file = await pickFile('.docx,.html,.htm,.txt,.doc');
      if (file) this.importFile(file);
      return;
    }
    if (id === '__recent__') { this.shell.renderBackstage('open', qs('.bs-main', this.shell.backstageEl)); return; }
    try {
      const res = await getDocument(id);
      touchRecent(res.document);
      location.hash = '#/word/' + res.document.id;
    } catch (err) {
      const file = await pickFile('.docx,.html,.htm,.txt,.doc');
      if (file) this.importFile(file);
    }
  }
  async importFile(file) {
    if (/\.docx$/i.test(file.name)) {
      try {
        const res = await importDocument('word', file);
        this.payload = res.payload;
        this.doc.name = res.name || this.doc.name.replace(/\.[^.]+$/, '');
        this.shell.setDocName(this.doc.name);
        this.render(); this.afterEdit();
        this.shell.toast('已导入「' + file.name + '」');
      } catch (err) { this.shell.toast('导入 .docx 失败：' + err.message, 'error'); }
      return;
    }
    const text = await file.text();
    let html = '';
    if (/\.html?$/i.test(file.name) || /\.doc$/i.test(file.name)) {
      const doc = new DOMParser().parseFromString(text, 'text/html');
      html = safeHtml(doc.body.innerHTML);
    } else {
      html = text.split(/\n{2,}/).map(p => '<p>' + esc(p).replace(/\n/g, '<br>') + '</p>').join('');
    }
    this.payload = createPayload('blank');
    this.payload.pages = [page(html)];
    this.render(); this.afterEdit();
    this.shell.toast('已导入「' + file.name + '」');
  }

  print() {
    this.save(true);
    setTimeout(() => window.print(), 120);
  }

  printPreview() {
    const p = this.payload.pages[0] ? this.payload.pages[0].body : '';
    return p.replace(/<img[^>]*>/g, '').slice(0, 1800);
  }

  info() {
    const c = this.wordCount();
    return [
      ['文档名称', esc(this.doc.name)],
      ['页数', String(c.pages)],
      ['字数', String(c.words)],
      ['创建时间', fmtDate(this.doc.created_at)],
      ['修改时间', fmtDate(this.doc.updated_at)],
      ['作者', '本地用户'],
      ['格式', 'Office 2019 Word 网页格式（JSON）'],
    ];
  }

  exports() {
    return [
      { id: 'docx', name: 'Word 文档 (.docx)', desc: '真正的 Office Open XML 文档' },
      { id: 'doc', name: 'Word 文档 (.doc)', desc: 'HTML 格式的 .doc，Word 可直接打开' },
      { id: 'html', name: '网页 (.html)', desc: '保留样式的独立网页' },
      { id: 'txt', name: '纯文本 (.txt)', desc: '只保留文字内容' },
      { id: 'pdf', name: 'PDF（打印）', desc: '调用浏览器打印，选择另存为 PDF' },
    ];
  }

  async exportAs(id) {
    if (id === 'pdf') return this.print();
    if (id === 'docx') {
      try {
        const blob = await exportDocument(this.doc.id, 'docx');
        download(this.doc.name + '.docx', blob);
        this.shell.toast('已导出 .docx');
      } catch (err) { this.shell.toast('导出 .docx 失败：' + err.message, 'error'); }
      return;
    }
    const html = this.documentHtml();
    if (id === 'html') return download(this.doc.name + '.html', html, 'text/html;charset=utf-8');
    if (id === 'doc') return download(this.doc.name + '.doc', html, 'application/msword');
    if (id === 'txt') {
      const txt = this.payload.pages.map(p => stripHtml(p.body)).join('\n\n');
      return download(this.doc.name + '.txt', txt, 'text/plain;charset=utf-8');
    }
  }

  documentHtml() {
    const body = this.payload.pages.map((p, i) => '<div class="page">' + (this.payload.page.header ? '<div class="header">' + this.payload.page.header + '</div>' : '') + p.body + (this.payload.page.pageNumbers ? '<div class="footer">' + (i + 1) + '</div>' : '') + '</div>').join('<div style="page-break-after:always"></div>');
    return '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(this.doc.name) + '</title><style>body{font-family:Calibri,"Noto Sans SC",sans-serif;font-size:11pt;line-height:1.5;background:#f3f2f1;margin:0}.page{width:816px;min-height:1056px;background:#fff;margin:22px auto;padding:96px;box-shadow:0 2px 8px rgba(0,0,0,.2)}h1{color:#2b579a;font-size:22pt;font-weight:400}h2{color:#2b579a;font-size:16pt;font-weight:400}table{border-collapse:collapse;width:100%}td,th{border:1px solid #bfbfbf;padding:5pt 7pt}blockquote{border-left:3px solid #2b579a;padding-left:12pt;color:#595959}.header,.footer{color:#8a8886;font-size:9pt;display:flex;justify-content:flex-end}@media print{body{background:#fff}.page{box-shadow:none;margin:0;page-break-after:always}}</style></head><body>' + body + '</body></html>';
  }

  share() { navigator.clipboard.writeText(location.href).then(() => this.shell.toast('链接已复制')).catch(() => this.shell.toast('浏览器拒绝访问剪贴板', 'warn')); }
  setTheme(theme) { this.theme = theme; localStorage.setItem('office2019.theme', theme); this.shell.applyTheme(theme); this.shell.openBackstage('options'); }
  getTheme() { return this.theme; }
  setOption(key, value) { if (key === 'autosave') { this.autosave = !!value; localStorage.setItem('office2019.autosave', value ? '1' : '0'); } }
  clearLocal() { localStorage.removeItem('office2019.recent.v1'); this.shell.toast('已清除浏览器本地缓存'); }
}

function stripHtml(html) {
  const d = document.createElement('div'); d.innerHTML = html || '';
  return d.textContent || '';
}
function parseCsv(text) {
  const rows = []; let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(file);
  });
}

function buildTabs() {
  return [
    { id: 'home', label: '开始', groups: [
      { label: '剪贴板', items: [big('paste', 'paste', '粘贴', { dropdown: true, menu: true }), col(
        [small('cut', 'cut', '剪切'), small('copy', 'copy', '复制')],
        [small('format-painter', 'painter', '格式刷')]
      )] },
      { label: '字体', items: [combo('font-family', 'Calibri', FONTS, 'wide'), combo('font-size', '11', SIZES, 'small'), col(
        [small('grow-font', 'format', '增大字体'), small('shrink-font', 'format', '缩小字体')]
      ), col(
        [small('bold', 'bold', ''), small('italic', 'italic', ''), small('underline', 'underline', ''), small('strike', 'strike', '')],
        [small('subscript', 'subscript', ''), small('superscript', 'superscript', ''), color('font-color', '', '#c00000', { icon: 'fontcolor' }), color('highlight', '', '#ffff00', { icon: 'highlight' })]
      ), col([small('clear-format', 'clear', '清除格式')])] },
      { label: '段落', items: [col(
        [small('bullets', 'bullets', ''), small('numbering', 'numbering', '')],
        [small('outdent', 'outdent', ''), small('indent', 'indent', '')]
      ), col(
        [small('align-left', 'alignleft', ''), small('align-center', 'aligncenter', ''), small('align-right', 'alignright', '')],
        [small('align-justify', 'justify', ''), small('line-spacing', 'linespacing', ''), small('shading', 'shading', '')]
      ), col([small('borders', 'borders', '边框')])] },
      { label: '样式', items: [combo('style', 'p', [{ value: 'p', label: '正文' }, { value: 'h1', label: '标题 1' }, { value: 'h2', label: '标题 2' }, { value: 'h3', label: '标题 3' }, { value: 'blockquote', label: '引用' }], 'wide'), big('style-menu', 'styles', '样式')] },
      { label: '编辑', items: [big('find', 'find', '查找'), big('replace', 'replace', '替换'), col([small('select-all', 'select', '选择全部')])] }
    ] },
    { id: 'insert', label: '插入', groups: [
      { label: '页面', items: [big('cover', 'cover', '封面'), big('blank-page', 'blankpage', '空白页'), big('page-break', 'pagebreak', '分页符')] },
      { label: '表格', items: [big('insert-table', 'table', '表格')] },
      { label: '插图', items: [big('insert-image', 'image', '图片'), big('insert-shape', 'shapes', '形状'), big('insert-textbox', 'textbox', '文本框'), big('smartart', 'smartart', 'SmartArt'), big('chart', 'chart', '图表')] },
      { label: '链接', items: [big('insert-link', 'link', '链接')] },
      { label: '批注', items: [big('comment', 'comment', '批注')] },
      { label: '页眉和页脚', items: [big('header', 'header', '页眉'), big('footer', 'footer', '页脚'), big('page-number', 'pagenum', '页码')] },
      { label: '文本', items: [big('insert-date', 'date', '日期'), big('insert-hr', 'breaks', '横线'), big('symbol', 'symbol', '符号'), big('equation', 'equation', '公式')] }
    ] },
    { id: 'design', label: '设计', groups: [
      { label: '文档格式', items: [big('theme', 'theme', '主题'), big('colors', 'colors', '颜色'), big('fonts', 'fonts', '字体'), big('spacing', 'spacing', '段落间距')] },
      { label: '页面背景', items: [big('watermark', 'tag', '水印'), big('page-color', 'fillcolor', '页面颜色'), big('page-borders', 'borders', '页面边框')] }
    ] },
    { id: 'layout', label: '布局', groups: [
      { label: '页面设置', items: [big('margins', 'margins', '页边距'), big('orientation', 'orientation', '纸张方向'), big('page-size', 'pagesize', '纸张大小'), big('columns', 'columns', '分栏')] },
      { label: '页面', items: [big('breaks', 'breaks', '分隔符'), big('line-numbers', 'linenumbers', '行号')] },
      { label: '段落', items: [big('indent', 'indent', '缩进'), big('spacing', 'spacing', '间距')] }
    ] },
    { id: 'references', label: '引用', groups: [
      { label: '目录', items: [big('toc', 'toc', '目录')] },
      { label: '脚注', items: [big('footnote', 'footnote', '插入脚注'), big('endnote', 'endnote', '插入尾注')] },
      { label: '引文与书目', items: [big('citation', 'citation', '插入引文'), big('bibliography', 'toc', '书目')] },
      { label: '题注', items: [big('caption', 'caption', '插入题注'), big('cross-ref', 'crossref', '交叉引用')] }
    ] },
    { id: 'mailings', label: '邮件', groups: [
      { label: '创建', items: [big('envelope', 'envelope', '信封'), big('labels', 'labels', '标签')] },
      { label: '邮件合并', items: [big('merge', 'merge', '开始邮件合并'), big('merge-fields', 'table', '插入合并域')] }
    ] },
    { id: 'review', label: '审阅', groups: [
      { label: '校对', items: [big('spell', 'spell', '拼写检查'), big('word-count', 'wordcount', '字数统计')] },
      { label: '批注', items: [big('comment', 'comment', '新建批注')] },
      { label: '修订', items: [big('track', 'track', '修订'), big('accept', 'accept', '接受'), big('reject', 'reject', '拒绝')] },
      { label: '比较', items: [big('compare', 'compare', '比较')] },
      { label: '保护', items: [big('protect', 'lock', '限制编辑')] }
    ] },
    { id: 'view', label: '视图', groups: [
      { label: '视图', items: [big('view-read', 'readmode', '阅读视图'), big('view-page', 'pageview', '页面视图'), big('view-web', 'webview', 'Web 版式')] },
      { label: '显示', items: [big('view-ruler', 'ruler', '标尺'), big('view-nav', 'navpane', '导航窗格')] },
      { label: '缩放', items: [big('zoom-page-width', 'fitpage', '页宽'), big('zoom-reset', 'onepage', '100%')] },
      { label: '窗口', items: [big('new-window', 'new', '新建窗口'), big('arrange', 'grid', '全部重排')] }
    ] },
    { id: 'help', label: '帮助', groups: [
      { label: '帮助', items: [big('help', 'help', '帮助'), big('whats-new', 'lightbulb', '新增功能')] },
      { label: '反馈', items: [big('feedback', 'feedback', '反馈')] }
    ] }
  ];
}

/* 让菜单/帮助命令在 Word 内也可用 */
WordApp.prototype.exec = (function (orig) {
  return function (cmd, arg, el) {
    if (cmd === 'margins') return this.marginsDialog();
    if (cmd === 'orientation') return this.orientationDialog();
    if (cmd === 'page-size') return this.pageSizeDialog();
    if (cmd === 'page-color') return this.pageColor();
    if (cmd === 'page-borders') return this.shell.toast('页面边框尚未实现');
    if (cmd === 'watermark') return this.watermarkDialog();
    if (cmd === 'theme') return this.themeDialog();
    if (cmd === 'protect') return this.shell.toast('限制编辑尚未实现');
    if (cmd === 'new-window') return window.open(location.href, '_blank');
    if (cmd === 'arrange') return this.shell.toast('网页版由浏览器管理窗口排列');
    if (cmd === 'feedback' || cmd === 'whats-new') return this.shell.about();
    return orig.call(this, cmd, arg, el);
  };
})(WordApp.prototype.exec);

WordApp.prototype.marginsDialog = function () {
  const m = this.payload.page.margins || { top: 1, bottom: 1, left: 1, right: 1 };
  this.shell.dialog({
    title: '页边距', narrow: true,
    body: ['上', '下', '左', '右'].map((label, i) => {
      const key = ['top', 'bottom', 'left', 'right'][i];
      return '<div class="field"><label>' + label + '（英寸）</label><div class="grow"><input class="office-input" id="mg-' + key + '" type="number" min="0" max="3" step="0.1" value="' + (m[key] ?? 1) + '"></div></div>';
    }).join('') + '<p class="hint">1 英寸 = 2.54 厘米。</p>',
    footer: [{ label: '取消' }, { label: '确定', primary: true, action: (d) => {
      for (const key of ['top', 'bottom', 'left', 'right']) this.payload.page.margins[key] = clamp(Number(qs('#mg-' + key, d.el).value) || 1, 0, 3);
      this.render(); this.afterEdit();
    } }]
  });
};
WordApp.prototype.orientationDialog = function () {
  const cur = this.payload.page.orientation || 'portrait';
  this.shell.dialog({
    title: '纸张方向', narrow: true,
    body: '<label class="check"><input type="radio" name="ori" value="portrait" ' + (cur === 'portrait' ? 'checked' : '') + '> 纵向</label><br><br><label class="check"><input type="radio" name="ori" value="landscape" ' + (cur === 'landscape' ? 'checked' : '') + '> 横向</label>',
    footer: [{ label: '取消' }, { label: '确定', primary: true, action: (d) => {
      const v = qs('input[name="ori"]:checked', d.el).value;
      this.payload.page.orientation = v; this.render(); this.afterEdit();
    } }]
  });
};
WordApp.prototype.pageSizeDialog = function () {
  const cur = this.payload.page.size || 'letter';
  this.shell.dialog({
    title: '纸张大小', narrow: true,
    body: '<select class="office-input" id="page-size-sel" style="width:100%"><option value="letter" ' + (cur === 'letter' ? 'selected' : '') + '>Letter（8.5 × 11 英寸）</option><option value="a4" ' + (cur === 'a4' ? 'selected' : '') + '>A4（210 × 297 毫米）</option></select>',
    footer: [{ label: '取消' }, { label: '确定', primary: true, action: (d) => { this.payload.page.size = qs('#page-size-sel', d.el).value; this.render(); this.afterEdit(); } }]
  });
};
WordApp.prototype.pageColor = function () {
  this.shell.palette(null, ['#ffffff', '#fff2cc', '#e2efda', '#deebf7', '#fce4d6', '#f2f2f2'], (c) => {
    this.docEl.style.background = c; this.shell.toast('已设置页面颜色（仅当前视图）');
  });
};
WordApp.prototype.watermarkDialog = function () {
  this.shell.prompt('水印文字', '草稿', '插入水印').then((txt) => {
    if (!txt) return;
    qsa('.word-page', this.docEl).forEach(p => {
      if (p.querySelector('.watermark')) return;
      const w = document.createElement('div');
      w.className = 'watermark';
      w.textContent = txt;
      w.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:80px;color:rgba(160,0,0,.10);transform:rotate(-28deg);pointer-events:none;font-weight:700;letter-spacing:8px';
      p.appendChild(w);
    });
    this.shell.toast('已插入水印');
  });
};
export const WORD_APP = { kind: KIND, label: APP_LABEL, templates: TEMPLATES, createPayload, App: WordApp, color: '#2b579a', letter: 'W' };

WordApp.prototype.themeDialog = function () {
  this.shell.dialog({
    title: '主题', wide: true,
    body: '<div class="bs-tpl-grid">' + [['Office', '#2b579a'], ['Facet', '#217346'], ['Ion', '#b7472a'], ['Retrospect', '#7719aa'], ['Slice', '#0f6cbd']].map(([n, c]) => '<button class="bs-tpl" data-theme-pick="' + c + '"><span class="thumb" style="background:' + c + '"></span><span class="nm">' + n + '</span></button>').join('') + '</div><p class="hint">主题会改变标题、表格表头与强调色（当前版本只改变强调色）。</p>',
    footer: [{ label: '关闭' }],
    onMount: (d) => d.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-theme-pick]'); if (!b) return;
      const c = b.dataset.themePick;
      qsa('.word-page h1,.word-page h2,.word-page h3', this.docEl).forEach(el => el.style.color = c);
      this.afterEdit(); this.shell.toast('已应用主题强调色');
    })
  });
};
