/* Office 2019 网页版 · Publisher（轻量页面排版） */
import { h, qs, qsa, on, delegate, esc, debounce, fmtDate, download, pickFile } from '../core/dom.js';
import { listDocuments, getDocument, createDocument, updateDocument, touchRecent, getRecent } from '../core/api.js';
import { Shell, big, small, sepItem } from '../core/shell.js';
import { icon } from '../core/icons.js';

export const KIND = 'publisher';
export const APP_LABEL = 'Publisher';
const PAGE_W = 816, PAGE_H = 1056;
const COLORS = ['#077568', '#0f6cbd', '#b7472a', '#7030a0', '#bf9000'];

function pid() { return 'p-' + Math.random().toString(36).slice(2, 9); }
function uid() { return 'e-' + Math.random().toString(36).slice(2, 9); }
function page(elements = [], extra = {}) { return { id: pid(), bg: '#ffffff', elements, ...extra }; }
function txt(text, x, y, w, h, style = {}) { return { id: uid(), type: 'text', x, y, w, h, text, style }; }
function rect(x, y, w, h, fill = '#077568') { return { id: uid(), type: 'rect', x, y, w, h, text: '', style: { fill, color: '#ffffff', radius: 3 } }; }

export const TEMPLATES = [
  { id: 'blank', name: '空白页面', desc: 'Letter 纵向，适合从零排版' },
  { id: 'flyer', name: '活动传单', desc: '大标题 + 色块 + 正文' },
  { id: 'newsletter', name: '简报', desc: '报头、栏目与正文' },
  { id: 'card', name: '卡片', desc: '居中标题与联系方式' },
];

export function createPayload(template = 'blank') {
  let pages;
  if (template === 'flyer') pages = [page([
    rect(0, 0, 816, 230, '#077568'),
    txt('秋季发布会', 64, 78, 680, 80, { size: 48, bold: true, color: '#ffffff' }),
    txt('2026 年 10 月 · 线上直播', 66, 166, 680, 32, { size: 17, color: '#d9f2ee' }),
    txt('把想法变成作品', 64, 296, 680, 54, { size: 30, bold: true, color: '#201f1e' }),
    txt('这是一份用 Publisher 网页版排版的传单。双击文字编辑；拖动左上角手柄移动对象。', 64, 366, 680, 90, { size: 15, color: '#605e5c' }),
    rect(64, 500, 688, 3, '#e1dfdd'),
    txt('时间：10 月 17 日 16:00\n地点：线上会议\n报名：example.com/event', 64, 540, 680, 120, { size: 16, color: '#323130' }),
  ])];
  else if (template === 'newsletter') pages = [page([
    txt('项目简报', 64, 64, 688, 60, { size: 38, bold: true, color: '#077568', align: 'center' }),
    txt('2026 年 10 月 · 第 1 期', 64, 126, 688, 24, { size: 12, color: '#605e5c', align: 'center' }),
    rect(64, 172, 688, 2, '#077568'),
    txt('本期要点', 64, 210, 300, 32, { size: 20, bold: true, color: '#201f1e' }),
    txt('• 完成 v3 发布\n• 新增版本历史\n• 下一步：Access/Publisher', 64, 252, 320, 120, { size: 14, color: '#323130' }),
    txt('项目进展', 420, 210, 332, 32, { size: 20, bold: true, color: '#201f1e' }),
    txt('Office 2019 网页版继续按 1:1 方向推进。本轮补充了 Publisher 轻量排版与页面导出。', 420, 252, 332, 120, { size: 14, color: '#323130' }),
    rect(64, 410, 688, 1, '#e1dfdd'),
    txt('联系编辑部：office@example.com', 64, 980, 688, 24, { size: 11, color: '#605e5c', align: 'center' }),
  ])];
  else if (template === 'card') pages = [page([
    rect(0, 0, 816, 1056, '#f3f8f7'),
    rect(80, 150, 656, 700, '#ffffff'),
    txt('谢谢', 110, 260, 596, 90, { size: 54, bold: true, color: '#077568', align: 'center' }),
    txt('感谢你使用 Office 2019 网页版', 110, 370, 596, 40, { size: 18, color: '#323130', align: 'center' }),
    txt('office2019.ai4everyone.top', 110, 620, 596, 28, { size: 14, color: '#605e5c', align: 'center' }),
  ])];
  else pages = [page([txt('双击这里开始排版', 90, 110, 636, 60, { size: 30, bold: true, color: '#077568' }), txt('插入文本、图片和形状，拖动对象左上角手柄移动。', 90, 190, 636, 80, { size: 15, color: '#605e5c' })])];
  return { schema: 1, pages, active: 0, zoom: 75, page: { size: 'letter', orientation: 'portrait' }, template };
}

function normalizePayload(p) {
  if (!p || !Array.isArray(p.pages) || !p.pages.length) return createPayload('blank');
  p.pages.forEach((pg) => {
    if (!Array.isArray(pg.elements)) pg.elements = [];
    if (!pg.bg) pg.bg = '#ffffff';
    pg.elements.forEach((el) => { if (!el.id) el.id = uid(); if (!el.style) el.style = {}; });
  });
  if (!p.page) p.page = { size: 'letter', orientation: 'portrait' };
  return p;
}

function buildTabs() {
  return [
    { id: 'home', label: '开始', groups: [
      { label: '剪贴板', items: [big('paste', 'paste', '粘贴')] },
      { label: '字体', items: [big('bold', 'bold', '加粗'), big('italic', 'italic', '斜体'), big('underline', 'underline', '下划线')] },
      { label: '段落', items: [big('align-left', 'alignleft', '左对齐'), big('align-center', 'aligncenter', '居中'), big('align-right', 'alignright', '右对齐')] },
      { label: '对象', items: [big('bring-front', 'front', '置于顶层'), big('send-back', 'back', '置于底层'), big('delete', 'trash', '删除')] },
    ] },
    { id: 'insert', label: '插入', groups: [
      { label: '页面', items: [big('new-page', 'blankpage', '新建页面'), big('duplicate-page', 'copy', '复制页面')] },
      { label: '插图', items: [big('insert-text', 'textbox', '文本框'), big('insert-image', 'image', '图片'), big('insert-shape', 'shapes', '形状')] },
    ] },
    { id: 'design', label: '页面设计', groups: [
      { label: '页面', items: [big('page-size', 'pagesize', '纸张大小'), big('page-bg', 'fillcolor', '页面背景')] },
      { label: '模板', items: [big('template', 'theme', '更换模板')] },
    ] },
    { id: 'view', label: '视图', groups: [
      { label: '显示', items: [big('zoom-in', 'zoomin', '放大'), big('zoom-out', 'zoomout', '缩小'), big('zoom-reset', 'zoomreset', '100%')] },
    ] },
  ];
}

export class PublisherApp {
  constructor({ doc }) {
    this.doc = doc;
    this.payload = normalizePayload(doc.payload);
    this.pageIndex = Math.min(this.payload.active || 0, this.payload.pages.length - 1);
    this.selectedId = null;
    this.zoom = this.payload.zoom || 75;
    this._save = debounce(() => this.save(true), 700);
  }

  get page() { return this.payload.pages[this.pageIndex]; }
  get selected() { return (this.page.elements || []).find(e => e.id === this.selectedId) || null; }

  mount(root) {
    this.shell = new Shell({ kind: KIND, appLabel: APP_LABEL, docName: this.doc.name, tabs: buildTabs(), activeTab: 'home',
      onCommand: (cmd, arg, el) => this.exec(cmd, arg, el), onSave: () => this.save(false), onClose: () => this.close(),
      onZoom: (z) => this.setZoom(z), app: this, statusLeft: '<span class="st-item">Publisher</span><span class="st-sep"></span><span class="st-item">Letter 纵向</span>' });
    const ws = this.shell.mount(root);
    this.ws = ws;
    ws.innerHTML = '<aside class="pub-left"><div class="pub-left-head"><span>页面</span><span id="pub-page-count"></span></div><div id="pub-pages" class="pub-pages"></div></aside>' +
      '<section class="pub-center"><div class="pub-stage" id="pub-stage"></div></section>' +
      '<aside class="pub-right" id="pub-right" aria-label="页面属性"></aside>';
    this.bind();
    this.renderAll();
  }

  bind() {
    delegate(this.ws, 'click', '[data-page-index]', (ev, el) => { this.saveCurrent(); this.pageIndex = Number(el.dataset.pageIndex); this.selectedId = null; this.renderAll(); });
    this.ws.addEventListener('input', (ev) => {
      const target = ev.target.closest('[data-el-id]');
      if (!target || !target.isContentEditable) return;
      const el = this.page.elements.find(x => x.id === target.dataset.elId);
      if (el) { el.text = target.innerText; this._save(); }
    });
    this.ws.addEventListener('pointerdown', (ev) => {
      const el = ev.target.closest('[data-el-id]');
      if (!el) { this.selectedId = null; this.renderRight(); return; }
      const id = el.dataset.elId;
      this.selectedId = id; this.renderRight();
      if (ev.target.closest('.pub-text') && ev.target.isContentEditable) return;
      const item = this.page.elements.find(x => x.id === id); if (!item) return;
      ev.preventDefault();
      const startX = ev.clientX, startY = ev.clientY, ox = item.x, oy = item.y;
      const move = (e) => { item.x = Math.max(0, Math.min(PAGE_W - item.w, ox + (e.clientX - startX) / (this.zoom / 100))); item.y = Math.max(0, Math.min(PAGE_H - item.h, oy + (e.clientY - startY) / (this.zoom / 100))); this.renderCanvas(); };
      const up = () => { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); this._save(); this.renderRight(); };
      document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
    });
    this.ws.addEventListener('keydown', (ev) => { if (ev.key === 'Delete' && this.selected && !ev.target.isContentEditable) this.deleteSelected(); });
  }

  renderAll() { this.renderPages(); this.renderCanvas(); this.renderRight(); this.shell.setDocName(this.doc.name); }
  renderPages() {
    const wrap = qs('#pub-pages', this.ws); if (!wrap) return;
    qs('#pub-page-count', this.ws).textContent = String(this.payload.pages.length);
    wrap.innerHTML = this.payload.pages.map((p, i) => '<button class="pub-thumb' + (i === this.pageIndex ? ' on' : '') + '" data-page-index="' + i + '" aria-label="第 ' + (i + 1) + ' 页"><span class="num">' + (i + 1) + '</span><span class="mini" style="background:' + p.bg + '">' + p.elements.slice(0, 8).map(e => '<i style="left:' + (e.x / PAGE_W * 100) + '%;top:' + (e.y / PAGE_H * 100) + '%;width:' + (e.w / PAGE_W * 100) + '%;height:' + (e.h / PAGE_H * 100) + '%;background:' + (e.style?.fill || (e.type === 'text' ? '#605e5c' : '#077568')) + '"></i>').join('') + '</span></button>').join('');
  }
  renderCanvas() {
    const stage = qs('#pub-stage', this.ws); if (!stage) return;
    const scale = this.zoom / 100;
    stage.innerHTML = '<div class="pub-page" style="width:' + PAGE_W + 'px;height:' + PAGE_H + 'px;transform:scale(' + scale + ');transform-origin:top left;background:' + this.page.bg + '">' + this.page.elements.map(el => this.elementHtml(el)).join('') + '</div>';
    stage.style.width = (PAGE_W * scale) + 'px'; stage.style.height = (PAGE_H * scale) + 'px';
  }
  elementHtml(el) {
    const st = el.style || {};
    const base = 'position:absolute;left:' + el.x + 'px;top:' + el.y + 'px;width:' + el.w + 'px;height:' + el.h + 'px;';
    if (el.type === 'image') return '<div class="pub-el" data-el-id="' + el.id + '" style="' + base + '"><img src="' + esc(el.src || '') + '" style="width:100%;height:100%;object-fit:cover;display:block" alt=""></div>';
    if (el.type === 'rect') return '<div class="pub-el pub-shape" data-el-id="' + el.id + '" style="' + base + 'background:' + (st.fill || '#077568') + ';border-radius:' + (st.radius || 0) + 'px"></div>';
    return '<div class="pub-el pub-text" data-el-id="' + el.id + '" contenteditable="true" spellcheck="false" style="' + base + 'font-family:' + esc(st.font || 'Calibri, "Noto Sans SC", sans-serif') + ';font-size:' + (st.size || 16) + 'px;font-weight:' + (st.bold ? 700 : 400) + ';font-style:' + (st.italic ? 'italic' : 'normal') + ';text-decoration:' + (st.underline ? 'underline' : 'none') + ';color:' + (st.color || '#201f1e') + ';text-align:' + (st.align || 'left') + ';line-height:1.35;white-space:pre-wrap">' + esc(el.text || '') + '</div>';
  }
  renderRight() {
    const pane = qs('#pub-right', this.ws); if (!pane) return;
    const el = this.selected;
    let html = '<div class="pub-pane-title">页面</div><div class="pub-pane-sec"><div class="row"><span>尺寸</span><span>' + PAGE_W + ' × ' + PAGE_H + ' px</span></div><div class="row"><span>背景</span><input type="color" id="pub-bg" aria-label="页面背景" value="' + this.page.bg + '"></div><div class="row"><span>缩放</span><span>' + this.zoom + '%</span></div></div>';
    if (el) {
      html += '<div class="pub-pane-title" style="margin-top:14px">所选对象</div><div class="pub-pane-sec"><div class="row"><span>位置</span><span>' + Math.round(el.x) + ', ' + Math.round(el.y) + '</span></div><div class="row"><span>大小</span><span>' + Math.round(el.w) + ' × ' + Math.round(el.h) + '</span></div>';
      if (el.type === 'text') html += '<div class="row"><span>字号</span><input class="office-input" id="pub-size" type="number" min="8" max="120" value="' + (el.style.size || 16) + '" style="width:64px"></div><div class="row"><span>颜色</span><input type="color" id="pub-color" aria-label="文字颜色" value="' + (el.style.color || '#201f1e') + '"></div><div class="row"><span>对齐</span><select class="office-input" id="pub-align"><option value="left">左</option><option value="center">居中</option><option value="right">右</option></select></div>';
      if (el.type === 'rect') html += '<div class="row"><span>填充</span><input type="color" id="pub-fill" aria-label="填充颜色" value="' + (el.style.fill || '#077568') + '"></div>';
      html += '<div class="row"><button class="btn btn-sm" id="pub-del">删除对象</button></div></div>';
    }
    pane.innerHTML = html;
    qs('#pub-bg', pane).oninput = (ev) => { this.page.bg = ev.target.value; this.renderCanvas(); this._save(); };
    if (el && el.type === 'text') {
      qs('#pub-size', pane).onchange = (ev) => { el.style.size = Number(ev.target.value) || 16; this.renderCanvas(); this._save(); };
      qs('#pub-color', pane).oninput = (ev) => { el.style.color = ev.target.value; this.renderCanvas(); this._save(); };
      qs('#pub-align', pane).value = el.style.align || 'left'; qs('#pub-align', pane).onchange = (ev) => { el.style.align = ev.target.value; this.renderCanvas(); this._save(); };
    }
    if (el && el.type === 'rect') qs('#pub-fill', pane).oninput = (ev) => { el.style.fill = ev.target.value; this.renderCanvas(); this._save(); };
    if (el) qs('#pub-del', pane).onclick = () => this.deleteSelected();
  }
  select(id) { this.selectedId = id; this.renderCanvas(); this.renderRight(); }
  setZoom(z) { this.zoom = Math.max(35, Math.min(150, Number(z) || 75)); this.payload.zoom = this.zoom; this.renderCanvas(); this.shell.setZoom(this.zoom, true); this._save(); }
  saveCurrent() { if (this.page) this.page.elements.forEach(el => { const node = qs('[data-el-id="' + el.id + '"]', this.ws); if (node && node.isContentEditable) el.text = node.innerText; }); this.payload.active = this.pageIndex; this.payload.zoom = this.zoom; }

  async save(silent = false) {
    this.saveCurrent();
    this.shell.setSaveState('saving');
    try { const res = await updateDocument(this.doc.id, { name: this.doc.name, payload: this.payload }); this.doc = res.document || this.doc; this.shell.setSaveState('saved'); if (!silent) this.shell.toast('已保存'); return true; }
    catch (err) { this.shell.setSaveState('error', '保存失败：' + err.message); if (!silent) this.shell.toast('保存失败：' + err.message, 'error'); return false; }
  }

  addText() { this.page.elements.push(txt('新文本框', 120, 160, 420, 90, { size: 20, color: '#201f1e' })); this.select(this.page.elements.at(-1).id); this._save(); }
  addShape() { this.page.elements.push(rect(120, 180, 280, 160, COLORS[this.page.elements.length % COLORS.length])); this.select(this.page.elements.at(-1).id); this._save(); }
  async addImage() { const f = await pickFile('image/*'); if (!f) return; const src = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result || '')); r.readAsDataURL(f); }); this.page.elements.push({ id: uid(), type: 'image', x: 120, y: 180, w: 300, h: 220, src, style: {} }); this.select(this.page.elements.at(-1).id); this._save(); }
  deleteSelected() { if (!this.selected) return; this.page.elements = this.page.elements.filter(e => e.id !== this.selectedId); this.selectedId = null; this.renderCanvas(); this.renderRight(); this._save(); }
  newPage() { this.saveCurrent(); this.payload.pages.push(page([])); this.pageIndex = this.payload.pages.length - 1; this.selectedId = null; this.renderAll(); this._save(); }
  duplicatePage() { this.saveCurrent(); this.payload.pages.splice(this.pageIndex + 1, 0, JSON.parse(JSON.stringify(this.page))); this.payload.pages[this.pageIndex + 1].id = pid(); this.pageIndex++; this.renderAll(); this._save(); }
  deletePage() { if (this.payload.pages.length <= 1) { this.shell.toast('至少保留一页', 'warn'); return; } this.payload.pages.splice(this.pageIndex, 1); this.pageIndex = Math.max(0, this.pageIndex - 1); this.renderAll(); this._save(); }

  exec(cmd, arg, el) {
    switch (cmd) {
      case 'save': return this.save(false);
      case 'insert-text': return this.addText();
      case 'insert-image': return this.addImage();
      case 'insert-shape': return this.addShape();
      case 'delete': return this.deleteSelected();
      case 'new-page': return this.newPage();
      case 'duplicate-page': return this.duplicatePage();
      case 'delete-page': return this.deletePage();
      case 'page-size': return this.shell.menu(el, [{ label: 'Letter 纵向 816×1056', action: () => { this.payload.page.size = 'letter'; this.shell.toast('Letter 尺寸已记录'); this._save(); } }, { label: 'A4 纵向 794×1123', action: () => { this.payload.page.size = 'a4'; this.shell.toast('A4 尺寸已记录（画布仍为 Letter）'); this._save(); } }]);
      case 'template': return this.shell.menu(el, TEMPLATES.map(t => ({ label: t.name, action: () => this.newFromTemplate(t.id) })));
      case 'zoom-in': return this.setZoom(this.zoom + 10);
      case 'zoom-out': return this.setZoom(this.zoom - 10);
      case 'zoom-reset': return this.setZoom(100);
      case 'bold': case 'italic': case 'underline': case 'align-left': case 'align-center': case 'align-right': {
        if (!this.selected) return this.shell.toast('先选中文本框', 'warn');
        const st = this.selected.style || (this.selected.style = {});
        if (cmd === 'bold') st.bold = !st.bold; else if (cmd === 'italic') st.italic = !st.italic; else if (cmd === 'underline') st.underline = !st.underline; else st.align = cmd.slice(6);
        this.renderCanvas(); this.renderRight(); this._save(); return;
      }
      case 'bring-front': if (this.selected) { this.page.elements = this.page.elements.filter(e => e.id !== this.selectedId).concat([this.selected]); this.renderCanvas(); this._save(); } return;
      case 'send-back': if (this.selected) { this.page.elements = [this.selected].concat(this.page.elements.filter(e => e.id !== this.selectedId)); this.renderCanvas(); this._save(); } return;
      case 'open': return this.openDoc('');
      default: return this.shell.toast('「' + cmd + '」未实现');
    }
  }

  async newFromTemplate(id) { const tpl = TEMPLATES.find(t => t.id === id) || TEMPLATES[0]; try { const res = await createDocument(KIND, tpl.id === 'blank' ? '出版物1' : tpl.name, createPayload(tpl.id)); touchRecent(res.document); location.hash = '#/publisher/' + res.document.id; } catch (err) { this.shell.toast('新建失败：' + err.message, 'error'); } }
  async openDoc(id) { if (!id) { const f = await pickFile('.json,application/json'); if (f) { try { const p = JSON.parse(await f.text()); this.payload = normalizePayload(p); this.pageIndex = 0; this.renderAll(); this._save(); } catch (_) { this.shell.toast('文件不是有效的 Publisher JSON', 'error'); } } return; } try { const res = await getDocument(id); touchRecent(res.document); location.hash = '#/publisher/' + res.document.id; } catch (_) {} }
  async loadRecent() { try { const res = await listDocuments(KIND); this.recentDocs = (res.documents || []).filter(d => d.id !== this.doc.id); } catch (_) { this.recentDocs = []; } }
  async saveAs() { const name = await this.shell.prompt('出版物名称', this.doc.name, '另存为'); if (!name) return; try { const res = await createDocument(KIND, name, this.payload); this.doc = res.document; touchRecent(this.doc); this.shell.setDocName(this.doc.name); location.hash = '#/publisher/' + this.doc.id; } catch (err) { this.shell.toast('另存为失败：' + err.message, 'error'); } }
  async close() { const ok = await this.save(true); if (ok) location.hash = '#/'; }
  print() { this.save(true); setTimeout(() => window.print(), 120); }
  printPreview() { return this.payload.pages.map((p, i) => '<div style="font-size:6px;margin-bottom:8px"><b>第 ' + (i + 1) + ' 页</b><br>' + p.elements.filter(e => e.type === 'text').map(e => esc(e.text)).join(' · ').slice(0, 300) + '</div>').join(''); }
  info() { return [['出版物', esc(this.doc.name)], ['页面', String(this.payload.pages.length)], ['纸张', this.payload.page.size], ['修改时间', fmtDate(this.doc.updated_at)], ['格式', 'Office 2019 Publisher 网页格式（JSON）']]; }
  exports() { return [{ id: 'html', name: '网页 (.html)', desc: '把每页导出为绝对定位网页' }, { id: 'pdf', name: 'PDF（打印）', desc: '调用浏览器打印，选择另存为 PDF' }]; }
  exportAs(id) { if (id === 'pdf') return this.print(); if (id === 'html') { this.saveCurrent(); const pages = this.payload.pages.map(p => '<div style="position:relative;width:' + PAGE_W + 'px;height:' + PAGE_H + 'px;background:' + p.bg + ';margin:0 auto 24px;box-shadow:0 2px 10px rgba(0,0,0,.2);overflow:hidden">' + p.elements.map(el => this.elementHtml(el)).join('') + '</div>').join(''); const html = '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(this.doc.name) + '</title><style>body{background:#e6e6e6;margin:0;padding:24px;font-family:Calibri,"Noto Sans SC",sans-serif}.pub-el{position:absolute}.pub-text{white-space:pre-wrap}</style></head><body>' + pages + '</body></html>'; return download(this.doc.name + '.html', html, 'text/html;charset=utf-8'); } }
  share() { navigator.clipboard.writeText(location.href).then(() => this.shell.toast('链接已复制')).catch(() => this.shell.toast('浏览器拒绝访问剪贴板', 'warn')); }
  setTheme() {}
  getTheme() { return 'office'; }
  setOption() {}
  clearLocal() {}
  destroy() { if (this.shell) this.shell.destroy(); }
}

export const PUBLISHER_APP = { kind: KIND, label: APP_LABEL, templates: TEMPLATES, createPayload, App: PublisherApp, color: '#077568', letter: 'P' };
