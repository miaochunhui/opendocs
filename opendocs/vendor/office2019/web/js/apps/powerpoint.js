/* PowerPoint 2019 网页版 */
import { h, qs, qsa, on, delegate, esc, debounce, fmtDate, download, pickFile, clamp } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { Shell, big, small, col, combo, color } from '../core/shell.js';
import { api, listDocuments, getDocument, createDocument, updateDocument, touchRecent, exportDocument, importDocument } from '../core/api.js';

export const KIND = 'powerpoint';
export const APP_LABEL = 'PowerPoint';
const W = 960, H = 540;
const THEMES = {
  office: { name: 'Office', bg: '#ffffff', accent: '#b7472a', text: '#201f1e', muted: '#605e5c', font: 'Calibri' },
  facet: { name: 'Facet', bg: '#f7f9f8', accent: '#217346', text: '#173d2b', muted: '#4f6f60', font: 'Calibri' },
  ion: { name: 'Ion', bg: '#0f1a24', accent: '#4cc2ff', text: '#ffffff', muted: '#a9c1d4', font: 'Calibri' },
  retrospect: { name: 'Retrospect', bg: '#fff8ee', accent: '#b7472a', text: '#3b2a1e', muted: '#7b6a5a', font: 'Georgia' },
};
const LAYOUTS = [
  { id: 'title', name: '标题幻灯片' },
  { id: 'title-content', name: '标题和内容' },
  { id: 'section', name: '节标题' },
  { id: 'two-content', name: '两栏内容' },
  { id: 'title-only', name: '仅标题' },
  { id: 'blank', name: '空白' },
];
const FONTS = ['Calibri', 'Arial', 'Georgia', 'Times New Roman', '宋体', '微软雅黑', '等线', '黑体'];
const SIZES = ['12', '14', '16', '18', '20', '24', '28', '32', '36', '40', '44', '54', '66', '80'];
const COLOR_GRID = ['#000000','#404040','#595959','#7f7f7f','#a5a5a5','#c9c9c9','#ffffff','#b7472a','#d83b01','#ffc000','#ffff00','#92d050','#00b050','#00b0f0','#0070c0','#002060','#7030a0','#217346','#2e75b6','#e7e6e6'];
const SERIES_COLORS_PPT = ['#b7472a', '#2e75b6', '#217346', '#7030a0', '#bf9000'];

export const TEMPLATES = [
  { id: 'blank', name: '空白演示文稿', desc: '从一张空白幻灯片开始' },
  { id: 'pitch', name: '产品介绍', desc: '标题、议程、特性与结束页' },
  { id: 'business', name: '商业计划', desc: '市场、方案与财务概览' },
  { id: 'education', name: '教学课件', desc: '课程目标、知识点与练习' },
  { id: 'portfolio', name: '作品集', desc: '项目展示与联系方式' },
];

function uid() { return 'el-' + Math.random().toString(36).slice(2, 9); }
function txt(text, x, y, w, hgt, style = {}) { return { id: uid(), type: 'text', x, y, w, h: hgt, text, style: { font: 'Calibri', size: 20, color: '#201f1e', bold: false, align: 'left', ...style } }; }
function rect(x, y, w, hgt, style = {}) { return { id: uid(), type: 'rect', x, y, w, h: hgt, text: '', style: { fill: '#b7472a', stroke: 'none', strokeWidth: 0, ...style } }; }
function roundRect(x, y, w, hgt, style = {}) { return { id: uid(), type: 'roundRect', x, y, w, h: hgt, text: '', style: { fill: '#f3f2f1', stroke: '#d2d0ce', strokeWidth: 1, ...style } }; }
function ellipse(x, y, w, hgt, style = {}) { return { id: uid(), type: 'ellipse', x, y, w, h: hgt, text: '', style: { fill: '#b7472a', stroke: 'none', strokeWidth: 0, ...style } }; }
function line(x, y, w, hgt, style = {}) { return { id: uid(), type: 'line', x, y, w, h: hgt, text: '', style: { stroke: '#b7472a', strokeWidth: 3, ...style } }; }
function slide(layout = 'title-content', elements = [], extra = {}) { return { id: 's-' + Math.random().toString(36).slice(2, 9), layout, elements, notes: '', transition: 'fade', bg: '', ...extra }; }

export function createPayload(template = 'blank') {
  if (template === 'pitch') return pitchDeck();
  if (template === 'business') return businessDeck();
  if (template === 'education') return educationDeck();
  if (template === 'portfolio') return portfolioDeck();
  return { schema: 1, slides: [slide('title-content', [txt('单击此处添加标题', 60, 190, 840, 100, { size: 44, bold: true, color: '#201f1e' }), txt('单击此处添加副标题', 60, 305, 840, 50, { size: 20, color: '#605e5c' })])], active: 0, theme: 'office', zoom: 100, template };
}

function pitchDeck() {
  return { schema: 1, slides: [
    slide('title', [rect(0, 0, 16, 540, { fill: '#b7472a' }), txt('Office 2019', 80, 170, 700, 90, { size: 64, bold: true, color: '#201f1e' }), txt('网页版产品介绍', 82, 270, 700, 46, { size: 26, color: '#b7472a' }), txt('2026 年 10 月 · 本地演示', 82, 465, 700, 30, { size: 14, color: '#8a8886' })], { bg: '#faf9f8' }),
    slide('title-content', [txt('今天的议程', 60, 54, 840, 60, { size: 36, bold: true }), txt('1  我们为什么做网页版', 80, 160, 760, 44, { size: 22 }), txt('2  五个应用与共同外壳', 80, 220, 760, 44, { size: 22 }), txt('3  文档、数据与部署', 80, 280, 760, 44, { size: 22 }), txt('4  下一步计划', 80, 340, 760, 44, { size: 22 }), rect(740, 140, 120, 8, { fill: '#b7472a' })]),
    slide('title-content', [txt('五个应用，一个 Office', 60, 50, 840, 60, { size: 36, bold: true }), roundRect(70, 150, 240, 220, { fill: '#2b579a', stroke: 'none' }), txt('Word', 100, 180, 180, 50, { size: 34, bold: true, color: '#ffffff' }), txt('文档 · 排版 · 打印', 100, 240, 180, 40, { size: 15, color: '#dbe7f7' }), roundRect(350, 150, 240, 220, { fill: '#217346', stroke: 'none' }), txt('Excel', 380, 180, 180, 50, { size: 34, bold: true, color: '#ffffff' }), txt('表格 · 公式 · 图表', 380, 240, 180, 40, { size: 15, color: '#dff3e6' }), roundRect(630, 150, 240, 220, { fill: '#b7472a', stroke: 'none' }), txt('PowerPoint', 660, 180, 200, 50, { size: 28, bold: true, color: '#ffffff' }), txt('幻灯片 · 放映', 660, 240, 180, 40, { size: 15, color: '#fbe3dc' })]),
    slide('section', [txt('谢谢', 60, 210, 840, 100, { size: 64, bold: true, align: 'center' }), txt('Office 2019 网页版 · 浏览器里完成工作', 60, 330, 840, 40, { size: 18, color: '#605e5c', align: 'center' })], { bg: '#faf9f8' }),
  ], active: 0, theme: 'office', zoom: 100, template: 'pitch' };
}
function businessDeck() {
  return { schema: 1, slides: [
    slide('title', [txt('商业计划', 70, 190, 820, 80, { size: 54, bold: true, color: '#217346' }), txt('2026 — 2028 · 执行摘要', 72, 290, 700, 36, { size: 20, color: '#605e5c' }), rect(70, 360, 160, 6, { fill: '#217346' })]),
    slide('title-content', [txt('市场机会', 60, 50, 840, 60, { size: 34, bold: true }), txt('浏览器办公套件的需求正在增长。', 60, 135, 820, 40, { size: 20 }), txt('•  零安装、跨设备', 80, 205, 760, 36, { size: 18 }), txt('•  文档留在本地服务端', 80, 250, 760, 36, { size: 18 }), txt('•  与现有 Office 操作习惯一致', 80, 295, 760, 36, { size: 18 }), rect(740, 120, 130, 170, { fill: '#e6f2ea' })]),
    slide('title-content', [txt('财务概览', 60, 50, 840, 60, { size: 34, bold: true }), txt('收入', 90, 160, 240, 34, { size: 16, color: '#605e5c' }), txt('¥ 2.0M', 90, 195, 260, 50, { size: 36, bold: true, color: '#217346' }), txt('成本', 390, 160, 240, 34, { size: 16, color: '#605e5c' }), txt('¥ 0.8M', 390, 195, 260, 50, { size: 36, bold: true, color: '#b7472a' }), txt('毛利', 690, 160, 200, 34, { size: 16, color: '#605e5c' }), txt('60%', 690, 195, 200, 50, { size: 36, bold: true, color: '#201f1e' })]),
  ], active: 0, theme: 'facet', zoom: 100, template: 'business' };
}
function educationDeck() {
  return { schema: 1, slides: [
    slide('title', [txt('认识 Office 2019', 70, 170, 820, 80, { size: 50, bold: true, color: '#7719aa' }), txt('信息技术课 · 第 1 课', 72, 270, 700, 36, { size: 20, color: '#605e5c' })]),
    slide('title-content', [txt('学习目标', 60, 50, 840, 60, { size: 34, bold: true, color: '#7719aa' }), txt('1  认识 Word、Excel、PowerPoint 的用途', 80, 150, 800, 40, { size: 20 }), txt('2  完成一份简单的文档、表格和演示', 80, 205, 800, 40, { size: 20 }), txt('3  学会保存、打开和导出文件', 80, 260, 800, 40, { size: 20 })]),
    slide('title-content', [txt('课堂练习', 60, 50, 840, 60, { size: 34, bold: true, color: '#7719aa' }), txt('用 Word 写一段自我介绍，插入一张表格。', 70, 150, 820, 40, { size: 19 }), txt('用 Excel 记录三次考试成绩并计算平均分。', 70, 205, 820, 40, { size: 19 }), txt('用 PowerPoint 做三页演示并放映。', 70, 260, 820, 40, { size: 19 })]),
  ], active: 0, theme: 'office', zoom: 100, template: 'education' };
}
function portfolioDeck() {
  return { schema: 1, slides: [
    slide('title', [txt('张 明', 70, 180, 820, 80, { size: 56, bold: true }), txt('产品设计师 / 前端工程师', 72, 280, 700, 36, { size: 20, color: '#605e5c' }), rect(70, 350, 120, 6, { fill: '#b7472a' })]),
    slide('title-content', [txt('精选项目', 60, 50, 840, 60, { size: 34, bold: true }), roundRect(70, 150, 360, 240, { fill: '#fbe3dc', stroke: '#b7472a' }), txt('浏览器办公套件', 95, 175, 310, 40, { size: 22, bold: true }), txt('从 0 到 1 设计并实现文档、表格、演示三个应用。', 95, 225, 310, 100, { size: 15, color: '#605e5c' }), roundRect(470, 150, 360, 240, { fill: '#e6f2ea', stroke: '#217346' }), txt('数据可视化平台', 495, 175, 310, 40, { size: 22, bold: true }), txt('为运营团队搭建实时仪表板与报表流水线。', 495, 225, 310, 100, { size: 15, color: '#605e5c' })]),
    slide('section', [txt('联系我', 60, 180, 840, 80, { size: 48, bold: true, align: 'center' }), txt('zhangming@example.com', 60, 290, 840, 36, { size: 20, align: 'center', color: '#b7472a' })]),
  ], active: 0, theme: 'office', zoom: 100, template: 'portfolio' };
}

export class PowerPointApp {
  constructor({ doc, config }) {
    this.doc = doc;
    this.config = config || {};
    this.payload = normalizePayload(doc.payload);
    this.slideIndex = clamp(Number(this.payload.active) || 0, 0, this.payload.slides.length - 1);
    this.selectedId = null;
    this.scale = 0.7;
    this.theme = localStorage.getItem('office2019.theme') || 'colorful';
    this.zoom = this.payload.zoom || 100;
    this.undoStack = []; this.redoStack = [];
    this.recentDocs = [];
    this._save = debounce(() => this.save(true), 700);
    this._fit = debounce(() => this.fitStage(), 60);
  }
  get slide() { return this.payload.slides[this.slideIndex]; }
  get themeDef() { return THEMES[this.payload.theme] || THEMES.office; }

  mount(root) {
    this.tabs = buildTabs();
    this.shell = new Shell({ kind: KIND, appLabel: APP_LABEL, docName: this.doc.name, tabs: this.tabs, app: this,
      onSave: () => this.save(false), onClose: () => this.close(), onCommand: (c,a,e) => this.exec(c,a,e), onZoom: (z) => this.setZoom(z), statusLeft: '' });
    this.workspace = this.shell.mount(root);
    this.shell.applyTheme(this.theme);
    this.workspace.classList.add('ppt-workspace');
    this.workspace.innerHTML = '<aside class="ppt-left" aria-label="幻灯片列表"><div class="ppt-left-head"><span>幻灯片</span><span>' + this.payload.slides.length + '</span></div><div class="ppt-thumbs" id="ppt-thumbs"></div></aside>' +
      '<section class="ppt-center"><div class="ppt-stage-wrap" id="ppt-stage-wrap"><div class="ppt-stage" id="ppt-stage"><div class="slide-canvas" id="ppt-canvas"></div></div></div>' +
      '<div class="ppt-notes"><div class="notes-head"><span>备注</span><span class="muted">仅自己可见</span></div><textarea id="ppt-notes" placeholder="单击此处添加备注…"></textarea></div></section>' +
      '<aside class="ppt-right" id="ppt-right" aria-label="格式设置"></aside>';
    this.thumbsEl = qs('#ppt-thumbs', this.workspace);
    this.stageWrap = qs('#ppt-stage-wrap', this.workspace);
    this.stage = qs('#ppt-stage', this.workspace);
    this.canvas = qs('#ppt-canvas', this.workspace);
    this.notesEl = qs('#ppt-notes', this.workspace);
    this.renderThumbs(); this.renderCanvas(); this.renderRightPane(); this.bind();
    this.notesEl.value = this.slide.notes || '';
    this.notesEl.addEventListener('input', () => { this.slide.notes = this.notesEl.value; this._save(); });
    this.shell.setZoom(this.zoom, true);
    this.fitStage();
    if (window.ResizeObserver) { this.ro = new ResizeObserver(() => this._fit()); this.ro.observe(this.stageWrap); }
    this.shell.setStatusLeft('<span class="st-item">幻灯片 ' + (this.slideIndex + 1) + ' / ' + this.payload.slides.length + '</span><span class="st-sep"></span><span class="st-item">' + (LAYOUTS.find(l => l.id === this.slide.layout)?.name || '') + '</span>');
    touchRecent(this.doc); this.loadRecent();
  }
  destroy() { this._save.cancel(); this._fit.cancel(); if (this.ro) this.ro.disconnect(); if (this.shell) this.shell.destroy(); }

  renderThumbs() {
    this.thumbsEl.innerHTML = '';
    this.payload.slides.forEach((s, i) => {
      const t = h('div', { class: 'ppt-thumb' + (i === this.slideIndex ? ' on' : ''), dataset: { slide: i } });
      t.innerHTML = '<span class="num">' + (i + 1) + '</span><div class="frame"><div class="mini" style="width:960px;height:540px;transform:scale(0.1667)">' + this.slideHtml(s, true) + '</div></div>';
      t.addEventListener('click', () => this.selectSlide(i));
      this.thumbsEl.appendChild(t);
    });
  }

  slideHtml(s, mini = false) {
    const theme = this.themeDef;
    const bg = s.bg || theme.bg;
    let html = '<div class="slide-canvas" style="background:' + bg + ';width:960px;height:540px;position:relative;overflow:hidden">';
    for (const el of s.elements) html += this.elementHtml(el, mini);
    html += '</div>';
    return html;
  }

  elementHtml(el, mini) {
    const st = el.style || {};
    const base = 'left:' + el.x + 'px;top:' + el.y + 'px;width:' + el.w + 'px;height:' + el.h + 'px;' + (el.rotation ? 'transform:rotate(' + el.rotation + 'deg);' : '');
    if (el.type === 'text') {
      const css = 'font-family:' + (st.font || 'Calibri') + ',Noto Sans SC,Microsoft YaHei,sans-serif;font-size:' + (st.size || 20) + 'px;color:' + (st.color || '#201f1e') + ';font-weight:' + (st.bold ? 700 : 400) + ';font-style:' + (st.italic ? 'italic' : 'normal') + ';text-align:' + (st.align || 'left') + ';line-height:1.25;white-space:pre-wrap;padding:2px 4px;';
      return '<div class="slide-el text-el' + (mini ? ' mini-el' : '') + '" data-id="' + el.id + '" style="' + base + '"><div class="el-content" style="' + css + '">' + esc(el.text || '') + '</div></div>';
    }
    if (el.type === 'rect' || el.type === 'roundRect' || el.type === 'ellipse') {
      const radius = el.type === 'ellipse' ? '50%' : el.type === 'roundRect' ? '12px' : '0';
      const fill = st.fill || '#b7472a';
      const border = st.stroke && st.stroke !== 'none' ? (st.strokeWidth || 1) + 'px solid ' + st.stroke : 'none';
      const textCss = 'display:flex;align-items:center;justify-content:center;font-family:' + (st.font || 'Calibri') + ',Noto Sans SC,Microsoft YaHei,sans-serif;font-size:' + (st.size || 20) + 'px;color:' + (st.color || '#fff') + ';font-weight:' + (st.bold ? 700 : 400) + ';text-align:center;white-space:pre-wrap;padding:6px;';
      return '<div class="slide-el shape-el' + (mini ? ' mini-el' : '') + '" data-id="' + el.id + '" style="' + base + '"><div class="el-content" style="background:' + fill + ';border:' + border + ';border-radius:' + radius + ';width:100%;height:100%;' + textCss + '">' + esc(el.text || '') + '</div></div>';
    }
    if (el.type === 'line') {
      return '<div class="slide-el shape-el' + (mini ? ' mini-el' : '') + '" data-id="' + el.id + '" style="' + base + '"><div style="width:100%;height:0;border-top:' + (st.strokeWidth || 3) + 'px solid ' + (st.stroke || '#b7472a') + ';position:absolute;top:50%"></div></div>';
    }
    if (el.type === 'image') {
      return '<div class="slide-el" data-id="' + el.id + '" style="' + base + '"><img src="' + esc(el.src || '') + '" style="width:100%;height:100%;object-fit:cover;display:block" alt=""></div>';
    }
    if (el.type === 'table') {
      const data = Array.isArray(el.data) ? el.data : [];
      let rows = '';
      for (const row of data) rows += '<tr>' + (Array.isArray(row) ? row : []).map(cell => '<td>' + esc(cell) + '</td>').join('') + '</tr>';
      return '<div class="slide-el table-el' + (mini ? ' mini-el' : '') + '" data-id="' + el.id + '" style="' + base + '"><table class="slide-table">' + rows + '</table></div>';
    }
    if (el.type === 'smartart') {
      const items = Array.isArray(el.items) ? el.items : [];
      return '<div class="slide-el smartart-el' + (mini ? ' mini-el' : '') + '" data-id="' + el.id + '" style="' + base + '">' + items.map((it, i) => '<span class="sa-node" style="background:' + (SERIES_COLORS_PPT[i % SERIES_COLORS_PPT.length]) + '">' + esc(it) + '</span>' + (i < items.length - 1 ? '<span class="sa-arrow">›</span>' : '')).join('') + '</div>';
    }
    return '';
  }

  renderCanvas() {
    const s = this.slide;
    const theme = this.themeDef;
    this.canvas.style.background = s.bg || theme.bg;
    this.canvas.innerHTML = '';
    for (const el of s.elements) this.canvas.appendChild(this.elementNode(el));
    this.applyScale();
    this.shell.setStatusLeft('<span class="st-item">幻灯片 ' + (this.slideIndex + 1) + ' / ' + this.payload.slides.length + '</span><span class="st-sep"></span><span class="st-item">' + (LAYOUTS.find(l => l.id === s.layout)?.name || '') + '</span>');
    this.notesEl.value = s.notes || '';
  }

  elementNode(el) {
    const wrap = document.createElement('div');
    wrap.innerHTML = this.elementHtml(el, false);
    const node = wrap.firstElementChild;
    if (this.selectedId === el.id) {
      node.classList.add('sel');
      for (const p of ['nw','n','ne','e','se','s','sw','w']) node.appendChild(h('span', { class: 'handle ' + p, 'data-handle': p }));
      node.appendChild(h('span', { class: 'rot', 'data-rot': '1' }));
    }
    if (el.type === 'text' || el.type === 'rect' || el.type === 'roundRect' || el.type === 'ellipse') {
      node.querySelector('.el-content').addEventListener('dblclick', (ev) => { ev.stopPropagation(); this.editText(el, node); });
    }
    node.addEventListener('mousedown', (ev) => this.onElementDown(ev, el, node));
    return node;
  }

  applyScale() {
    this.canvas.style.transform = 'scale(' + this.scale + ')';
    this.stage.style.width = (W * this.scale) + 'px';
    this.stage.style.height = (H * this.scale) + 'px';
  }

  fitStage() {
    if (!this.stageWrap) return;
    const rect = this.stageWrap.getBoundingClientRect();
    const availW = Math.max(200, rect.width - 48);
    const availH = Math.max(160, rect.height - 26);
    const base = Math.min(availW / W, availH / H);
    this.scale = Math.min(base * (this.zoom / 100), 1.6);
    this.applyScale();
  }
  setZoom(z, silent = false) {
    this.zoom = clamp(Number(z) || 100, 40, 200); this.payload.zoom = this.zoom; this.fitStage(); this.shell.setZoom(this.zoom, true); if (!silent) this._save();
  }
  selectSlide(i) {
    this.slideIndex = clamp(i, 0, this.payload.slides.length - 1);
    this.payload.active = this.slideIndex; this.selectedId = null;
    this.renderThumbs(); this.renderCanvas(); this.renderRightPane(); this._save();
  }
  select(el) { this.selectedId = el ? el.id : null; this.renderCanvas(); this.renderRightPane(); }

  onElementDown(ev, el, node) {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    if (this._editing) return;
    const handle = ev.target.closest('[data-handle]');
    const rot = ev.target.closest('[data-rot]');
    this.selectedId = el.id;
    this.renderCanvas();
    if (handle) { this.startResize(ev, el, handle.dataset.handle); return; }
    if (rot) { this.startRotate(ev, el); return; }
    this.startMove(ev, el);
  }

  startMove(ev, el) {
    const sx = ev.clientX, sy = ev.clientY, ox = el.x, oy = el.y;
    const move = (e) => {
      el.x = Math.round(ox + (e.clientX - sx) / this.scale);
      el.y = Math.round(oy + (e.clientY - sy) / this.scale);
      const node = this.canvas.querySelector('[data-id="' + el.id + '"]'); if (node) { node.style.left = el.x + 'px'; node.style.top = el.y + 'px'; }
    };
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); this.pushUndo(); this._save(); this.renderRightPane(); };
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
  }
  startResize(ev, el, dir) {
    ev.preventDefault(); ev.stopPropagation();
    const sx = ev.clientX, sy = ev.clientY, o = { x: el.x, y: el.y, w: el.w, h: el.h };
    const move = (e) => {
      const dx = (e.clientX - sx) / this.scale, dy = (e.clientY - sy) / this.scale;
      if (dir.includes('e')) el.w = Math.max(20, o.w + dx);
      if (dir.includes('s')) el.h = Math.max(20, o.h + dy);
      if (dir.includes('w')) { el.w = Math.max(20, o.w - dx); el.x = o.x + (o.w - el.w); }
      if (dir.includes('n')) { el.h = Math.max(20, o.h - dy); el.y = o.y + (o.h - el.h); }
      const node = this.canvas.querySelector('[data-id="' + el.id + '"]');
      if (node) { node.style.left = el.x + 'px'; node.style.top = el.y + 'px'; node.style.width = el.w + 'px'; node.style.height = el.h + 'px'; }
    };
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); this._save(); this.renderCanvas(); };
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
  }
  startRotate(ev, el) {
    ev.preventDefault(); ev.stopPropagation();
    const rect = this.stage.getBoundingClientRect();
    const cx = rect.left + (el.x + el.w / 2) * this.scale, cy = rect.top + (el.y + el.h / 2) * this.scale;
    const move = (e) => {
      const ang = Math.atan2(e.clientY - cy, e.clientX - cx) * 180 / Math.PI + 90;
      el.rotation = Math.round(ang);
      const node = this.canvas.querySelector('[data-id="' + el.id + '"]'); if (node) node.style.transform = 'rotate(' + el.rotation + 'deg)';
    };
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); this._save(); this.renderCanvas(); };
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
  }

  editText(el, node) {
    const content = node.querySelector('.el-content');
    this._editing = true;
    node.classList.add('editing');
    content.contentEditable = 'true';
    content.focus();
    const range = document.createRange(); range.selectNodeContents(content); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
    const finish = () => {
      this._editing = false;
      el.text = content.innerText;
      content.contentEditable = 'false';
      node.classList.remove('editing');
      this.pushUndo(); this._save(); this.renderCanvas(); this.renderThumbs();
    };
    content.addEventListener('blur', finish, { once: true });
    content.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); content.blur(); } });
  }

  bind() {
    this.canvas.addEventListener('mousedown', (ev) => { if (ev.target === this.canvas || ev.target.classList.contains('slide-canvas')) { this.selectedId = null; this.renderCanvas(); } });
    this.thumbsEl.addEventListener('contextmenu', (ev) => {
      const t = ev.target.closest('[data-slide]'); if (!t) return; ev.preventDefault();
      this.slideMenu(t, Number(t.dataset.slide));
    });
    this.workspace.addEventListener('keydown', (ev) => this.onKey(ev));
    this.workspace.tabIndex = 0;
    this.workspace.addEventListener('mousedown', () => this.workspace.focus());
    if (this.canvas) this.canvas.addEventListener('click', (ev) => { const el = ev.target.closest('.slide-el'); if (!el) { this.selectedId = null; this.renderCanvas(); } });
  }

  onKey(ev) {
    if (this._editing) return;
    if (ev.key === 'Delete' || ev.key === 'Backspace') { if (this.selectedId) { ev.preventDefault(); this.deleteElement(); } return; }
    if (ev.key === 'F5') { ev.preventDefault(); this.startShow(); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'm') { ev.preventDefault(); this.addSlide('title-content'); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'd') { ev.preventDefault(); this.duplicateSlide(this.slideIndex); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); this.save(false); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') { ev.preventDefault(); this.undo(); return; }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y') { ev.preventDefault(); this.redo(); return; }
    const el = this.selectedElement();
    if (!el) return;
    const step = ev.shiftKey ? 10 : 1;
    if (ev.key === 'ArrowLeft') { el.x -= step; ev.preventDefault(); this.renderCanvas(); this._save(); }
    if (ev.key === 'ArrowRight') { el.x += step; ev.preventDefault(); this.renderCanvas(); this._save(); }
    if (ev.key === 'ArrowUp') { el.y -= step; ev.preventDefault(); this.renderCanvas(); this._save(); }
    if (ev.key === 'ArrowDown') { el.y += step; ev.preventDefault(); this.renderCanvas(); this._save(); }
  }

  selectedElement() { return this.slide.elements.find(e => e.id === this.selectedId) || null; }

  slideMenu(anchor, i) {
    this.shell.menu(anchor, [
      { label: '新建幻灯片', icon: 'new', action: () => this.addSlide('title-content') },
      { label: '复制幻灯片', icon: 'duplicate', action: () => this.duplicateSlide(i) },
      { label: '删除幻灯片', icon: 'trash', danger: true, action: () => this.deleteSlide(i) },
      { sep: true },
      { label: '上移', icon: 'back', action: () => this.moveSlide(i, -1) },
      { label: '下移', icon: 'forward', action: () => this.moveSlide(i, 1) },
    ]);
  }

  addSlide(layout = 'title-content') {
    this.pushUndo();
    const s = layout === 'blank' ? slide('blank', []) : slide(layout, this.layoutElements(layout));
    this.payload.slides.splice(this.slideIndex + 1, 0, s);
    this.selectSlide(this.slideIndex + 1);
    this.renderThumbs(); this._save();
  }
  layoutElements(layout) {
    const theme = this.themeDef;
    if (layout === 'title') return [txt('单击此处添加标题', 60, 190, 840, 100, { size: 44, bold: true, color: theme.text }), txt('单击此处添加副标题', 60, 305, 840, 50, { size: 20, color: theme.muted })];
    if (layout === 'section') return [txt('节标题', 60, 210, 840, 100, { size: 44, bold: true, align: 'center', color: theme.text })];
    if (layout === 'two-content') return [txt('单击此处添加标题', 60, 50, 840, 60, { size: 36, bold: true, color: theme.text }), roundRect(60, 145, 400, 320, { fill: '#f3f2f1', stroke: '#d2d0ce' }), roundRect(500, 145, 400, 320, { fill: '#f3f2f1', stroke: '#d2d0ce' })];
    if (layout === 'title-only') return [txt('单击此处添加标题', 60, 50, 840, 70, { size: 40, bold: true, color: theme.text })];
    return [txt('单击此处添加标题', 60, 54, 840, 60, { size: 36, bold: true, color: theme.text }), txt('单击此处添加文本', 70, 145, 820, 320, { size: 20, color: theme.muted })];
  }
  duplicateSlide(i) {
    this.pushUndo();
    const copy = JSON.parse(JSON.stringify(this.payload.slides[i]));
    copy.id = 's-' + Math.random().toString(36).slice(2, 9);
    copy.elements.forEach(e => e.id = uid());
    this.payload.slides.splice(i + 1, 0, copy);
    this.selectSlide(i + 1); this.renderThumbs(); this._save();
  }
  deleteSlide(i) {
    if (this.payload.slides.length <= 1) { this.shell.toast('演示文稿至少要保留一张幻灯片', 'warn'); return; }
    this.pushUndo();
    this.payload.slides.splice(i, 1);
    this.selectSlide(Math.min(i, this.payload.slides.length - 1)); this.renderThumbs(); this._save();
  }
  moveSlide(i, dir) {
    const j = i + dir; if (j < 0 || j >= this.payload.slides.length) return;
    this.pushUndo(); const [s] = this.payload.slides.splice(i, 1); this.payload.slides.splice(j, 0, s);
    this.selectSlide(j); this.renderThumbs(); this._save();
  }
  deleteElement() {
    if (!this.selectedId) return;
    this.pushUndo();
    this.slide.elements = this.slide.elements.filter(e => e.id !== this.selectedId);
    this.selectedId = null; this.renderCanvas(); this.renderThumbs(); this._save();
  }

  addTable() {
    this.shell.dialog({
      title: '插入表格', narrow: true,
      body: '<div class="field"><label>行数</label><div class="grow"><input class="office-input" id="ppt-rows" type="number" min="1" max="12" value="3"></div></div><div class="field"><label>列数</label><div class="grow"><input class="office-input" id="ppt-cols" type="number" min="1" max="8" value="3"></div></div>',
      footer: [{ label: '取消' }, { label: '插入', primary: true, action: (d) => {
        const rows = Math.max(1, Math.min(12, Number(qs('#ppt-rows', d.el).value) || 3));
        const cols = Math.max(1, Math.min(8, Number(qs('#ppt-cols', d.el).value) || 3));
        const data = [];
        for (let r = 0; r < rows; r++) {
          const row = [];
          for (let c = 0; c < cols; c++) row.push(r === 0 ? '列 ' + (c + 1) : '');
          data.push(row);
        }
        this.pushUndo();
        const el = { id: uid(), type: 'table', x: 160, y: 140, w: 480, h: Math.max(80, rows * 38), data, style: {} };
        this.slide.elements.push(el); this.select(el); this._save();
      } }]
    });
  }

  addSmartArt() {
    this.pushUndo();
    const el = { id: uid(), type: 'smartart', x: 120, y: 170, w: 720, h: 120, items: ['想法', '设计', '交付'], style: {} };
    this.slide.elements.push(el); this.select(el); this._save();
  }

  addText() {
    this.pushUndo();
    const el = txt('单击此处添加文本', 120, 140, 520, 120, { size: 24, color: this.themeDef.text });
    this.slide.elements.push(el); this.select(el); this._save();
  }
  addShape(kind) {
    this.pushUndo();
    const theme = this.themeDef;
    const el = kind === 'line' ? line(140, 300, 420, 4, { stroke: theme.accent }) : kind === 'ellipse' ? ellipse(160, 150, 220, 160, { fill: theme.accent }) : roundRect(160, 150, 260, 160, { fill: theme.accent, stroke: 'none' });
    this.slide.elements.push(el); this.select(el); this._save();
  }
  async addImage() {
    const file = await pickFile('image/png,image/jpeg,image/webp,image/gif');
    if (!file) return;
    if (file.size > 6 * 1024 * 1024) { this.shell.toast('图片超过 6 MB 上限', 'error'); return; }
    const src = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(file); });
    this.pushUndo();
    const el = { id: uid(), type: 'image', x: 220, y: 120, w: 480, h: 300, src, style: {} };
    this.slide.elements.push(el); this.select(el); this._save();
  }

  renderRightPane() {
    const pane = qs('#ppt-right', this.workspace);
    if (!pane) return;
    const el = this.selectedElement();
    const theme = this.themeDef;
    let html = '<div class="ppt-pane-title">版式</div><div class="ppt-layouts">' + LAYOUTS.map(l => '<div class="ppt-layout' + (l.id === this.slide.layout ? ' on' : '') + '" data-layout="' + l.id + '"><div class="lk"><i style="left:20%;top:20%;width:60%;height:12%"></i><i style="left:20%;top:45%;width:60%;height:6%"></i><i style="left:20%;top:58%;width:44%;height:6%"></i></div><div class="cap">' + l.name + '</div></div>').join('') + '</div>';
    html += '<div class="ppt-pane-title" style="margin-top:16px">主题</div><div class="ppt-color-row">' + Object.entries(THEMES).map(([id, t]) => '<button class="ppt-color" title="' + t.name + '" data-theme="' + id + '" style="background:' + t.accent + '"></button>').join('') + '</div>';
    html += '<div class="ppt-pane-title" style="margin-top:16px">幻灯片背景</div><div class="ppt-color-row">' + ['#ffffff','#faf9f8','#f3f2f1','#fff8ee','#0f1a24','#173d2b','#fbe3dc','#e6f2ea'].map(c => '<button class="ppt-color" title="背景 ' + c + '" aria-label="背景 ' + c + '" data-bg="' + c + '" style="background:' + c + '"></button>').join('') + '</div>';
    if (el) {
      html += '<div class="ppt-pane-title" style="margin-top:16px">所选对象</div><div class="ppt-pane-sec"><div class="row"><span>位置</span><span>' + Math.round(el.x) + ', ' + Math.round(el.y) + '</span></div><div class="row"><span>大小</span><span>' + Math.round(el.w) + ' × ' + Math.round(el.h) + '</span></div>';
      if (el.type === 'text') html += '<div class="row"><span>字号</span><input class="office-input" id="pane-size" type="number" min="8" max="120" value="' + (el.style.size || 20) + '" style="width:64px"></div>';
      html += '</div>';
      html += '<div class="ppt-pane-title" style="margin-top:16px">动画</div><div class="ppt-pane-sec"><div class="ppt-color-row">' +
        [['appear', '出现'], ['fade', '淡出'], ['fly', '飞入'], ['', '无']].map(([id, label]) => '<button class="btn btn-sm" data-anim="' + id + '" style="' + ((el.animation || '') === id ? 'border-color:#b7472a;color:#b7472a' : '') + '">' + label + '</button>').join('') + '</div></div>';
    }
    pane.innerHTML = html;
    pane.querySelectorAll('[data-layout]').forEach(b => b.onclick = () => this.setLayout(b.dataset.layout));
    pane.querySelectorAll('[data-theme]').forEach(b => b.onclick = () => this.applyTheme(b.dataset.theme));
    pane.querySelectorAll('[data-bg]').forEach(b => b.onclick = () => { this.pushUndo(); this.slide.bg = b.dataset.bg; this.renderCanvas(); this.renderThumbs(); this._save(); });
    pane.querySelectorAll('[data-anim]').forEach(b => b.onclick = () => this.setAnimation(b.dataset.anim || null));
    const size = qs('#pane-size', pane);
    if (size) size.onchange = () => this.setTextStyle({ size: Number(size.value) });
  }

  setLayout(id) {
    this.pushUndo();
    this.slide.layout = id;
    if (!this.slide.elements.length || id !== 'blank') this.slide.elements = this.layoutElements(id);
    this.selectedId = null; this.renderCanvas(); this.renderRightPane(); this.renderThumbs(); this._save();
  }
  applyTheme(id) { this.payload.theme = id; this.pushUndo(); this.renderCanvas(); this.renderThumbs(); this.renderRightPane(); this._save(); }
  setAnimation(type) {
    const el = this.selectedElement();
    if (!el) { this.shell.toast('先选中一个对象', 'warn'); return; }
    this.pushUndo();
    if (type) el.animation = type; else delete el.animation;
    this.renderRightPane(); this._save();
    this.shell.toast(type ? '已设置动画：' + ({ appear: '出现', fade: '淡出', fly: '飞入' }[type] || type) : '已移除动画');
  }

  setTextStyle(patch) {
    const el = this.selectedElement();
    if (!el || el.type !== 'text') { this.shell.toast('先选中一个文本框', 'warn'); return; }
    this.pushUndo(); el.style = { ...el.style, ...patch };
    for (const [k, v] of Object.entries(patch)) if (v == null) delete el.style[k];
    this.renderCanvas(); this._save();
  }
  setShapeStyle(patch) {
    const el = this.selectedElement();
    if (!el) return;
    this.pushUndo(); el.style = { ...el.style, ...patch };
    for (const [k, v] of Object.entries(patch)) if (v == null) delete el.style[k];
    this.renderCanvas(); this._save();
  }

  applyTransition(id, all = false) {
    this.pushUndo();
    if (all) this.payload.slides.forEach(s => s.transition = id); else this.slide.transition = id;
    this._save(); this.shell.toast('已设置切换效果：' + id);
  }

  startShow(fromCurrent = true, presenter = false) {
    if (this._show) return;
    const start = fromCurrent ? this.slideIndex : 0;
    const overlay = h('div', { class: 'ppt-present' });
    this._show = { index: start, overlay, presenter };
    const render = () => {
      const s = this.payload.slides[this._show.index];
      overlay.innerHTML = '';
      const wrap = h('div', { class: 'slide-canvas', style: 'width:960px;height:540px;background:' + (s.bg || this.themeDef.bg) + ';position:relative;overflow:hidden' });
      for (const el of s.elements) { const tmp = document.createElement('div'); tmp.innerHTML = this.elementHtml(el, false); wrap.appendChild(tmp.firstElementChild); }
      const scale = Math.min((innerWidth - 40) / W, (innerHeight - 80) / H);
      wrap.style.transform = 'scale(' + scale + ')'; wrap.style.transformOrigin = 'center center';
      overlay.appendChild(h('div', { style: 'width:' + (W * scale) + 'px;height:' + (H * scale) + 'px;display:flex;align-items:center;justify-content:center' }, wrap));
      (this._showTimers || []).forEach(t => clearTimeout(t));
      this._showTimers = [];
      let delay = 250;
      for (const el of s.elements) {
        if (!el.animation) continue;
        const node = wrap.querySelector('[data-id="' + el.id + '"]');
        if (!node) continue;
        node.style.transition = 'opacity .35s ease, transform .35s ease';
        node.style.opacity = '0';
        if (el.animation === 'fly') node.style.transform = 'translateX(-50px)';
        const at = delay; delay += 260;
        this._showTimers.push(setTimeout(() => { node.style.opacity = '1'; node.style.transform = 'none'; }, at));
      }
      overlay.appendChild(h('div', { class: 'present-bar' }, h('span', {}, (this._show.index + 1) + ' / ' + this.payload.slides.length), h('span', { style: 'color:#ccc' }, '← → 切换 · Esc 退出')));
      overlay.appendChild(h('button', { class: 'present-exit', onclick: () => this.stopShow() }, '退出放映'));
      if (this._show.presenter) this.renderPresenter(overlay, s);
      overlay.onclick = (ev) => { if (!ev.target.closest('.present-bar') && !ev.target.closest('.present-exit')) this.nextShow(1); };
    };
    this._show.render = render;
    document.body.appendChild(overlay);
    render();
    this._showKey = (ev) => {
      if (ev.key === 'Escape') this.stopShow();
      else if (ev.key === 'ArrowRight' || ev.key === ' ' || ev.key === 'Enter') this.nextShow(1);
      else if (ev.key === 'ArrowLeft') this.nextShow(-1);
    };
    document.addEventListener('keydown', this._showKey);
  }
  renderPresenter(overlay, s) {
    const next = this.payload.slides[this._show.index + 1];
    const nextText = next ? ((next.elements.find(e => e.type === 'text') || {}).text || '（无文本）') : '（结束）';
    const panel = document.createElement('div');
    panel.className = 'presenter-panel';
    panel.innerHTML = '<div class="pp-title">演示者视图</div>' +
      '<div class="pp-slide">第 ' + (this._show.index + 1) + ' / ' + this.payload.slides.length + ' 张</div>' +
      '<div class="pp-label">下一张</div><div class="pp-next">' + esc(nextText) + '</div>' +
      '<div class="pp-label">备注</div><div class="pp-notes">' + esc(s.notes || '（无备注）') + '</div>' +
      '<div class="pp-label">计时</div><div class="pp-timer" id="pp-timer">00:00</div>';
    overlay.appendChild(panel);
    if (this._showTimer) clearInterval(this._showTimer);
    const began = Date.now();
    this._showTimer = setInterval(() => {
      const sec = Math.floor((Date.now() - began) / 1000);
      const t = qs('#pp-timer', overlay);
      if (t) t.textContent = String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
    }, 500);
  }

  nextShow(dir) {
    if (!this._show) return;
    this._show.index = clamp(this._show.index + dir, 0, this.payload.slides.length - 1);
    this._show.render();
  }
  stopShow() {
    if (!this._show) return;
    document.removeEventListener('keydown', this._showKey);
    (this._showTimers || []).forEach(t => clearTimeout(t)); this._showTimers = [];
    if (this._showTimer) { clearInterval(this._showTimer); this._showTimer = null; }
    this._show.overlay.remove(); this._show = null;
  }

  pushUndo() { this.undoStack.push(JSON.stringify(this.payload)); if (this.undoStack.length > 50) this.undoStack.shift(); this.redoStack = []; }
  undo() { if (!this.undoStack.length) return; this.redoStack.push(JSON.stringify(this.payload)); this.payload = JSON.parse(this.undoStack.pop()); this.slideIndex = clamp(this.slideIndex, 0, this.payload.slides.length - 1); this.selectedId = null; this.renderThumbs(); this.renderCanvas(); this.renderRightPane(); this._save(); }
  redo() { if (!this.redoStack.length) return; this.undoStack.push(JSON.stringify(this.payload)); this.payload = JSON.parse(this.redoStack.pop()); this.slideIndex = clamp(this.slideIndex, 0, this.payload.slides.length - 1); this.selectedId = null; this.renderThumbs(); this.renderCanvas(); this.renderRightPane(); this._save(); }

  exec(cmd, arg, el) {
    switch (cmd) {
      case 'save': return this.save(false);
      case 'undo': return this.undo();
      case 'redo': return this.redo();
      case 'print': return this.print();
      case 'bold': return this.setTextStyle({ bold: !(this.selectedElement() && this.selectedElement().style.bold) });
      case 'italic': return this.setTextStyle({ italic: !(this.selectedElement() && this.selectedElement().style.italic) });
      case 'underline': return this.setTextStyle({ underline: true });
      case 'font-family': return this.setTextStyle({ font: arg });
      case 'font-size': return this.setTextStyle({ size: Number(arg) });
      case 'font-color': if (!arg) { this.shell.palette(el, COLOR_GRID, c => this.exec('font-color', c)); return; } return this.setTextStyle({ color: arg });
      case 'fill-color': if (!arg) { this.shell.palette(el, COLOR_GRID, c => this.exec('fill-color', c)); return; } return this.setShapeStyle({ fill: arg });
      case 'outline-color': if (!arg) { this.shell.palette(el, COLOR_GRID, c => this.exec('outline-color', c)); return; } return this.setShapeStyle({ stroke: arg });
      case 'align-left': return this.setTextStyle({ align: 'left' });
      case 'align-center': return this.setTextStyle({ align: 'center' });
      case 'align-right': return this.setTextStyle({ align: 'right' });
      case 'new-slide': return this.addSlide('title-content');
      case 'duplicate-slide': return this.duplicateSlide(this.slideIndex);
      case 'delete-slide': return this.deleteSlide(this.slideIndex);
      case 'layout': return this.shell.menu(el, LAYOUTS.map(l => ({ label: l.name, action: () => this.setLayout(l.id) })));
      case 'insert-text': return this.addText();
      case 'insert-table': return this.addTable();
      case 'smartart': return this.addSmartArt();
      case 'insert-shape': return this.shell.menu(el, [
        { label: '矩形', icon: 'shapes', action: () => this.addShape('rect') },
        { label: '圆角矩形', icon: 'shapes', action: () => this.addShape('roundRect') },
        { label: '椭圆', icon: 'shapes', action: () => this.addShape('ellipse') },
        { label: '线条', icon: 'breaks', action: () => this.addShape('line') },
      ]);
      case 'insert-image': return this.addImage();
      case 'animation': return this.shell.menu(el, [
        { label: '出现', icon: 'animation', action: () => this.setAnimation('appear') },
        { label: '淡出', icon: 'animation', action: () => this.setAnimation('fade') },
        { label: '飞入', icon: 'animation', action: () => this.setAnimation('fly') },
        { label: '无', icon: 'clear', action: () => this.setAnimation(null) },
      ]);
      case 'anim-preview': return this.startShow(true);
      case 'theme': return this.shell.menu(el, Object.entries(THEMES).map(([id, t]) => ({ label: t.name, action: () => this.applyTheme(id) })));
      case 'transition': return this.shell.menu(el, ['fade', 'push', 'wipe', 'none'].map(t => ({ label: { fade: '淡出', push: '推入', wipe: '擦除', none: '无' }[t], action: () => this.applyTransition(t) })));
      case 'transition-all': return this.applyTransition(this.slide.transition || 'fade', true);
      case 'preview-transition': return this.startShow(true);
      case 'slideshow': return this.startShow(true);
      case 'presenter-view': return this.startShow(true, true);
      case 'slideshow-start': return this.startShow(false);
      case 'delete-element': return this.deleteElement();
      case 'zoom-in': return this.setZoom(this.zoom + 10);
      case 'zoom-out': return this.setZoom(this.zoom - 10);
      case 'zoom-reset': return this.setZoom(100);
      case 'help': return this.shell.help();
      case 'options': return this.shell.openBackstage('options');
      case 'account': return this.shell.openBackstage('account');
      default: return this.shell.toast('「' + cmd + '」尚未实现（已登记在保真度台账）。');
    }
  }

  async save(silent = false) {
    this.shell.setSaveState('saving'); this.payload.active = this.slideIndex; this.payload.zoom = this.zoom;
    try { const res = await updateDocument(this.doc.id, { name: this.doc.name, payload: this.payload }); this.doc = res.document || this.doc; this.shell.setSaveState('saved'); if (!silent) this.shell.toast('已保存到本机服务端'); return true; }
    catch (err) { this.shell.setSaveState('error', '保存失败：' + err.message); if (!silent) this.shell.toast('保存失败：' + err.message, 'error'); return false; }
  }
  async saveAs() {
    const name = await this.shell.prompt('演示文稿名称', this.doc.name, '另存为'); if (!name) return;
    try { const res = await createDocument(KIND, name, this.payload); this.doc = res.document; touchRecent(this.doc); this.shell.setDocName(this.doc.name); location.hash = '#/powerpoint/' + this.doc.id; }
    catch (err) { this.shell.toast('另存为失败：' + err.message, 'error'); }
  }
  async close() { const ok = await this.save(true); if (!ok) { const leave = await this.shell.confirm('演示文稿没有保存成功，仍要关闭吗？'); if (!leave) return; } location.hash = '#/'; }
  async newFromTemplate(id) { const tpl = TEMPLATES.find(t => t.id === id) || TEMPLATES[0]; try { const res = await createDocument(KIND, tpl.id === 'blank' ? '演示文稿1' : tpl.name, createPayload(tpl.id)); touchRecent(res.document); location.hash = '#/powerpoint/' + res.document.id; } catch (err) { this.shell.toast('新建失败：' + err.message, 'error'); } }
  async openDoc(id) {
    if (!id) {
      const file = await pickFile('.pptx');
      if (file) this.importFile(file);
      return;
    }
    if (id === '__recent__') { this.shell.renderBackstage('open', qs('.bs-main', this.shell.backstageEl)); return; }
    try { const res = await getDocument(id); touchRecent(res.document); location.hash = '#/powerpoint/' + res.document.id; } catch (_) {}
  }
  async importFile(file) {
    try {
      const res = await importDocument('powerpoint', file);
      this.payload = normalizePayload(res.payload);
      this.slideIndex = 0; this.selectedId = null;
      this.doc.name = res.name || this.doc.name;
      this.shell.setDocName(this.doc.name);
      this.renderThumbs(); this.renderCanvas(); this.renderRightPane(); this._save();
      this.shell.toast('已导入「' + file.name + '」');
    } catch (err) { this.shell.toast('导入 .pptx 失败：' + err.message, 'error'); }
  }
  async loadRecent() { try { const res = await listDocuments(KIND); this.recentDocs = (res.documents || []).filter(d => d.id !== this.doc.id); this.shell.recentDocs = this.recentDocs; } catch (_) { this.recentDocs = []; } }
  print() { this.save(true); setTimeout(() => window.print(), 120); }
  printPreview() { return this.payload.slides.map((s, i) => '<div style="font-size:6px;margin-bottom:8px"><b>第 ' + (i + 1) + ' 页</b><br>' + esc(s.elements.filter(e => e.type === 'text').map(e => e.text).join(' · ')) + '</div>').join(''); }
  info() { return [['演示文稿名称', esc(this.doc.name)], ['幻灯片', String(this.payload.slides.length)], ['主题', this.themeDef.name], ['修改时间', fmtDate(this.doc.updated_at)], ['格式', 'Office 2019 PowerPoint 网页格式（JSON）']]; }
  exports() { return [{ id: 'pptx', name: 'PowerPoint 演示文稿 (.pptx)', desc: '真正的 Office Open XML 演示文稿' }, { id: 'html', name: '网页 (.html)', desc: '把每张幻灯片导出为网页' }, { id: 'pdf', name: 'PDF（打印）', desc: '调用浏览器打印，选择另存为 PDF' }]; }
  async exportAs(id) {
    if (id === 'pdf') return this.print();
    if (id === 'pptx') {
      try {
        const blob = await exportDocument(this.doc.id, 'pptx');
        download(this.doc.name + '.pptx', blob);
        this.shell.toast('已导出 .pptx');
      } catch (err) { this.shell.toast('导出 .pptx 失败：' + err.message, 'error'); }
      return;
    }
    if (id === 'html') {
      const slides = this.payload.slides.map(s => '<div class="slide" style="background:' + (s.bg || this.themeDef.bg) + '">' + s.elements.map(e => this.elementHtml(e, false)).join('') + '</div>').join('');
      const html = '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(this.doc.name) + '</title><style>body{background:#e6e6e6;font-family:Calibri,"Noto Sans SC",sans-serif;margin:0;padding:24px}.slide{width:960px;height:540px;position:relative;overflow:hidden;margin:0 auto 24px;box-shadow:0 2px 10px rgba(0,0,0,.2)}.slide-el{position:absolute}.el-content{width:100%;height:100%}</style></head><body>' + slides + '</body></html>';
      return download(this.doc.name + '.html', html, 'text/html;charset=utf-8');
    }
  }
  share() { navigator.clipboard.writeText(location.href).then(() => this.shell.toast('链接已复制')).catch(() => this.shell.toast('浏览器拒绝访问剪贴板', 'warn')); }
  setTheme(theme) { this.theme = theme; localStorage.setItem('office2019.theme', theme); this.shell.applyTheme(theme); this.shell.openBackstage('options'); }
  getTheme() { return this.theme; }
  setOption(key, value) { if (key === 'autosave') localStorage.setItem('office2019.autosave', value ? '1' : '0'); }
  clearLocal() { localStorage.removeItem('office2019.recent.v1'); this.shell.toast('已清除浏览器本地缓存'); }
}

function normalizePayload(p) {
  if (!p || !Array.isArray(p.slides) || !p.slides.length) return createPayload('blank');
  p.slides.forEach(s => { if (!Array.isArray(s.elements)) s.elements = []; if (!s.notes) s.notes = ''; });
  return p;
}

function buildTabs() {
  return [
    { id: 'home', label: '开始', groups: [
      { label: '剪贴板', items: [big('paste', 'paste', '粘贴', { dropdown: true }), col([small('cut', 'cut', '剪切'), small('copy', 'copy', '复制')], [small('format-painter', 'painter', '格式刷')])] },
      { label: '幻灯片', items: [big('new-slide', 'new', '新建幻灯片'), big('layout', 'layout', '版式'), big('delete-slide', 'trash', '删除')] },
      { label: '字体', items: [combo('font-family', 'Calibri', FONTS, 'wide'), combo('font-size', '20', SIZES, 'small'), col([small('bold', 'bold', ''), small('italic', 'italic', ''), small('underline', 'underline', '')]), color('font-color', '', '#201f1e', { icon: 'fontcolor' })] },
      { label: '段落', items: [col([small('align-left', 'alignleft', ''), small('align-center', 'aligncenter', ''), small('align-right', 'alignright', '')])] },
      { label: '形状', items: [color('fill-color', '', '#b7472a', { icon: 'fillcolor' }), color('outline-color', '', '#b7472a', { icon: 'outlinecolor' }), big('insert-shape', 'shapes', '形状')] },
      { label: '编辑', items: [big('find', 'find', '查找'), big('replace', 'replace', '替换'), big('select-all', 'select', '选择')] }
    ] },
    { id: 'insert', label: '插入', groups: [
      { label: '幻灯片', items: [big('new-slide', 'new', '新建幻灯片'), big('duplicate-slide', 'duplicate', '复制')] },
      { label: '表格', items: [big('insert-table', 'table', '表格'), big('smartart', 'smartart', 'SmartArt')] },
      { label: '插图', items: [big('insert-image', 'image', '图片'), big('insert-shape', 'shapes', '形状'), big('insert-text', 'textbox', '文本框')] },
      { label: '链接', items: [big('insert-link', 'link', '链接')] },
      { label: '文本', items: [big('insert-date', 'date', '日期'), big('insert-slide-number', 'pagenum', '幻灯片编号')] }
    ] },
    { id: 'design', label: '设计', groups: [
      { label: '主题', items: [big('theme', 'theme', '主题'), big('colors', 'colors', '变体'), big('fonts', 'fonts', '字体')] },
      { label: '自定义', items: [big('slide-size', 'pagesize', '幻灯片大小'), big('background', 'fillcolor', '设置背景格式')] }
    ] },
    { id: 'transitions', label: '切换', groups: [
      { label: '切换到此幻灯片', items: [big('transition', 'transition', '切换效果'), big('transition-all', 'select', '全部应用'), big('preview-transition', 'slideshow', '预览')] },
      { label: '计时', items: [combo('duration', '0.5', ['0.5', '0.75', '1', '1.5', '2'], 'small'), big('advance-click', 'checkbox', '单击鼠标时')] }
    ] },
    { id: 'animations', label: '动画', groups: [
      { label: '动画', items: [big('animation', 'animation', '添加动画'), big('animation-pane', 'navpane', '动画窗格')] },
      { label: '计时', items: [combo('anim-duration', '0.5', ['0.5', '0.75', '1', '1.5'], 'small'), big('anim-preview', 'slideshow', '预览')] }
    ] },
    { id: 'slideshow', label: '幻灯片放映', groups: [
      { label: '开始放映', items: [big('slideshow-start', 'slideshow', '从头开始'), big('slideshow', 'slideshow', '从当前开始')] },
      { label: '设置', items: [big('set-up-show', 'options', '设置幻灯片放映'), big('hide-slide', 'junk', '隐藏幻灯片')] },
      { label: '监视器', items: [big('presenter-view', 'people', '使用演示者视图')] }
    ] },
    { id: 'review', label: '审阅', groups: [
      { label: '校对', items: [big('spell', 'spell', '拼写检查'), big('word-count', 'wordcount', '字数统计')] },
      { label: '批注', items: [big('comment', 'comment', '新建批注')] },
      { label: '比较', items: [big('compare', 'compare', '比较')] }
    ] },
    { id: 'view', label: '视图', groups: [
      { label: '演示文稿视图', items: [big('view-normal', 'pageview', '普通'), big('view-sorter', 'grid', '幻灯片浏览'), big('view-notes', 'notes', '备注页'), big('view-reading', 'readmode', '阅读视图')] },
      { label: '显示', items: [big('view-ruler', 'ruler', '标尺'), big('view-grid', 'grid', '网格线')] },
      { label: '缩放', items: [big('zoom-reset', 'onepage', '100%'), big('zoom-page-width', 'fitpage', '适应窗口')] }
    ] },
    { id: 'help', label: '帮助', groups: [{ label: '帮助', items: [big('help', 'help', '帮助'), big('whats-new', 'lightbulb', '新增功能')] }, { label: '反馈', items: [big('feedback', 'feedback', '反馈')] }] }
  ];
}

export const POWERPOINT_APP = { kind: KIND, label: APP_LABEL, templates: TEMPLATES, createPayload, App: PowerPointApp, color: '#b7472a', letter: 'P' };
