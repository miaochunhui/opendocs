/* Excel 2019 网页版 */
import { h, qs, qsa, on, delegate, esc, debounce, fmtDate, download, pickFile, clamp } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { Shell, big, small, col, combo, color } from '../core/shell.js';
import { api, listDocuments, getDocument, createDocument, updateDocument, touchRecent, exportDocument, importDocument } from '../core/api.js';
import {
  COLS, ROWS, DEFAULT_COL_WIDTH, DEFAULT_ROW_HEIGHT, SERIES_COLORS,
  colName, colIndex, keyOf, parseRef, parseRange, normalizeRange, rangeText,
  createSheet, getCell, setCell, clearCell, recalcSheet, displayCell, formatValue,
  createPayload as coreCreatePayload, usedRange, sheetToCsv, csvEscape
} from './excel-core.js';

export { COLS, ROWS };
export const KIND = 'excel';
export const APP_LABEL = 'Excel';
export const createPayload = coreCreatePayload;
export const TEMPLATES = [
  { id: 'blank', name: '空白工作簿', desc: '从空白表格开始' },
  { id: 'dashboard', name: '销售仪表板', desc: '公式、合计与柱形图' },
  { id: 'budget', name: '年度预算', desc: '预算与实际对比' },
  { id: 'invoice', name: '发票', desc: '明细与税额' },
  { id: 'calendar', name: '日历', desc: '月历版式' },
  { id: 'gradebook', name: '成绩单', desc: '总分、平均与等级' },
];

const FONTS = ['Calibri', 'Arial', 'Times New Roman', '宋体', '微软雅黑', '等线', '黑体'];
const SIZES = ['9', '10', '11', '12', '14', '16', '18', '20', '24', '28', '36'];
const COLOR_GRID = ['#000000','#404040','#595959','#7f7f7f','#a5a5a5','#c9c9c9','#e7e6e6','#ffffff','#c00000','#ff0000','#ffc000','#ffff00','#92d050','#00b050','#00b0f0','#0070c0','#002060','#7030a0','#217346','#2e75b6'];
const NUM_FORMATS = [
  ['general', '常规'], ['number', '数值'], ['currency', '货币'], ['accounting', '会计专用'],
  ['percent', '百分比'], ['comma', '千位分隔'], ['date', '短日期'], ['integer', '整数'],
];
const BORDERS = [
  ['1px solid #7f7f7f', '所有框线'], ['1px solid #217346', '外侧框线（绿色）'], ['2px solid #000000', '粗外侧框线'], ['none', '无框线'],
];

export class ExcelApp {
  constructor({ doc, config }) {
    this.doc = doc;
    this.config = config || {};
    this.payload = normalizePayload(doc.payload);
    this.sheetIndex = clamp(Number(this.payload.active) || 0, 0, this.payload.sheets.length - 1);
    this.values = {};
    this.sel = { r1: 0, c1: 0, r2: 0, c2: 0 };
    this.active = { r: 0, c: 0 };
    this.zoom = this.payload.zoom || 100;
    this.editing = null;
    this.undoStack = [];
    this.redoStack = [];
    this.recentDocs = [];
    this.theme = localStorage.getItem('office2019.theme') || 'colorful';
    this._save = debounce(() => this.save(true), 700);
    this._onDocMove = null;
    this._onDocUp = null;
  }

  get sheet() { return this.payload.sheets[this.sheetIndex]; }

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
    this.workspace.classList.add('excel-workspace');
    this.workspace.innerHTML = `
      <div class="excel-formula">
        <div class="name-box" id="xl-name" title="名称框">A1</div>
        <button class="fx-btn" title="插入函数" data-cmd="insert-function">fx</button>
        <input class="formula-input" id="xl-formula" spellcheck="false" aria-label="公式栏">
      </div>
      <div class="excel-grid-wrap" id="xl-wrap" tabindex="0"><div id="xl-grid-host"></div><div id="xl-charts"></div></div>
      <div class="sheetbar" id="xl-sheetbar"></div>`;
    this.gridWrap = qs('#xl-wrap', this.workspace);
    this.gridHost = qs('#xl-grid-host', this.workspace);
    this.chartsEl = qs('#xl-charts', this.workspace);
    this.formulaInput = qs('#xl-formula', this.workspace);
    this.nameBox = qs('#xl-name', this.workspace);
    this.sheetBar = qs('#xl-sheetbar', this.workspace);
    this.shell.setZoom(this.zoom, true);
    this.renderGrid();
    this.renderSheetBar();
    this.bind();
    this.selectCell(0, 0);
    this.loadRecent();
    this._save.cancel();
    touchRecent(this.doc);
  }

  destroy() {
    this._save.cancel();
    if (this._onDocMove) document.removeEventListener('mousemove', this._onDocMove);
    if (this._onDocUp) document.removeEventListener('mouseup', this._onDocUp);
    if (this.shell) this.shell.destroy();
  }

  normalizePayload(p) {
    if (!p || !Array.isArray(p.sheets) || !p.sheets.length) return coreCreatePayload('blank');
    p.sheets.forEach(s => {
      if (!s.cells || typeof s.cells !== 'object') s.cells = {};
      if (!s.colWidths) s.colWidths = {};
      if (!s.rowHeights) s.rowHeights = {};
      if (!Array.isArray(s.charts)) s.charts = [];
      if (!Array.isArray(s.merges)) s.merges = [];
      if (!Array.isArray(s.hiddenRows)) s.hiddenRows = [];
      if (!Array.isArray(s.conditional)) s.conditional = [];
      if (!Array.isArray(s.validations)) s.validations = [];
      if (!s.name) s.name = 'Sheet1';
    });
    return p;
  }

  /* ---------------- 网格 ---------------- */
  mergeFor(r, c) {
    const merges = this.sheet.merges || [];
    return merges.find(m => r >= m.r1 && r <= m.r2 && c >= m.c1 && c <= m.c2) || null;
  }

  renderGrid() {
    const sheet = this.sheet;
    this.values = recalcSheet(sheet).values;
    const merges = Array.isArray(sheet.merges) ? sheet.merges : [];
    const covered = new Map();
    for (const m of merges) {
      for (let r = m.r1; r <= m.r2; r++) for (let c = m.c1; c <= m.c2; c++) covered.set(keyOf(r, c), m);
    }
    let html = '<table class="excel-grid' + (sheet.showGrid === false ? ' no-grid' : '') + '" id="xl-grid" cellspacing="0"><colgroup><col style="width:42px">';
    for (let c = 0; c < COLS; c++) html += '<col style="width:' + (sheet.colWidths[colName(c)] || DEFAULT_COL_WIDTH) + 'px">';
    html += '</colgroup><thead><tr><th class="corner" data-corner="1"><span class="sr-only">行和列标题</span></th>';
    for (let c = 0; c < COLS; c++) html += '<th class="col-head" data-c="' + c + '">' + colName(c) + '</th>';
    html += '</tr></thead><tbody>';
    const hiddenRows = Array.isArray(sheet.hiddenRows) ? sheet.hiddenRows : [];
    for (let r = 0; r < ROWS; r++) {
      html += '<tr' + (hiddenRows.includes(r) ? ' style="display:none"' : '') + '><th class="row-head" data-r="' + r + '">' + (r + 1) + '</th>';
      for (let c = 0; c < COLS; c++) {
        const m = covered.get(keyOf(r, c));
        if (m && !(r === m.r1 && c === m.c1)) continue;
        const cell = sheet.cells[keyOf(r, c)];
        const text = displayCell(sheet, r, c, this.values);
        const isNum = typeof this.values[keyOf(r, c)] === 'number';
        const est = this.effectiveStyle(r, c, cell && cell.style);
        const cls = 'cell' + (isNum && !(est && est.align) ? ' num' : '') + (est ? styleClasses(est) : '') + (m ? ' merged' : '');
        const span = m ? ' colspan="' + (m.c2 - m.c1 + 1) + '" rowspan="' + (m.r2 - m.r1 + 1) + '"' : '';
        const freeze = this.sheet.freeze || {};
        let frozen = '';
        if (r < (freeze.rows || 0)) frozen += 'position:sticky;top:' + (22 + r * 21) + 'px;z-index:4;background:#fff;';
        if (c < (freeze.cols || 0)) frozen += 'position:sticky;left:' + (42 + c * (sheet.colWidths[colName(c)] || DEFAULT_COL_WIDTH)) + 'px;z-index:5;background:#fff;';
        html += '<td class="' + cls + (frozen ? ' frozen' : '') + '" data-r="' + r + '" data-c="' + c + '"' + span + ' style="' + cellCss(est) + frozen + '">' + esc(text) + '</td>';
      }
      html += '</tr>';
    }
    html += '</tbody></table>';
    this.gridHost.innerHTML = html;
    this.grid = qs('#xl-grid', this.gridHost);
    this.cellEls = Array.from({ length: ROWS }, () => []);
    qsa('td.cell', this.grid).forEach(td => {
      const r = Number(td.dataset.r), c = Number(td.dataset.c);
      const m = this.mergeFor(r, c);
      if (m) {
        for (let rr = m.r1; rr <= m.r2; rr++) for (let cc = m.c1; cc <= m.c2; cc++) this.cellEls[rr][cc] = td;
      } else this.cellEls[r][c] = td;
    });
    this.applyZoom();
    this.updateSelection();
    this.renderCharts();
  }

  refreshValues() {
    const sheet = this.sheet;
    this.values = recalcSheet(sheet).values;
    qsa('td.cell', this.grid).forEach(td => {
      if (td.firstChild && td.firstChild.tagName === 'INPUT') return;
      const r = Number(td.dataset.r), c = Number(td.dataset.c);
      const cell = sheet.cells[keyOf(r, c)];
      const text = displayCell(sheet, r, c, this.values);
      if (td.textContent !== text) td.textContent = text;
      const est = this.effectiveStyle(r, c, cell && cell.style);
      const isNum = typeof this.values[keyOf(r, c)] === 'number';
      td.classList.toggle('num', isNum && !(est && est.align));
      td.classList.toggle('err', typeof this.values[keyOf(r, c)] === 'string' && String(this.values[keyOf(r, c)]).startsWith('#'));
      td.style.cssText = cellCss(est);
    });
    this.updateSelection();
    this.renderCharts();
  }

  applyZoom() {
    if (this.grid) this.grid.style.zoom = this.zoom / 100;
  }

  setZoom(z, silent = false) {
    this.zoom = clamp(Number(z) || 100, 50, 200);
    this.payload.zoom = this.zoom;
    this.applyZoom();
    this.shell.setZoom(this.zoom, true);
    if (!silent) this._save();
  }

  cellEl(r, c) { return this.cellEls && this.cellEls[r] ? this.cellEls[r][c] : null; }

  selectCell(r, c, extend = false) {
    r = clamp(r, 0, ROWS - 1); c = clamp(c, 0, COLS - 1);
    const m = this.mergeFor(r, c);
    if (m) { r = m.r1; c = m.c1; }
    if (extend) { this.sel.r2 = r; this.sel.c2 = c; }
    else if (m) this.sel = { r1: m.r1, c1: m.c1, r2: m.r2, c2: m.c2 };
    else this.sel = { r1: r, c1: c, r2: r, c2: c };
    this.active = { r, c };
    this.updateSelection();
    this.gridWrap.focus({ preventScroll: true });
    const td = this.cellEl(r, c);
    if (td) td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  updateSelection() {
    const n = normalizeRange(this.sel);
    qsa('td.cell', this.grid).forEach(td => {
      const r = Number(td.dataset.r), c = Number(td.dataset.c);
      const m = this.mergeFor(r, c);
      const r1 = m ? m.r1 : r, r2 = m ? m.r2 : r, c1 = m ? m.c1 : c, c2 = m ? m.c2 : c;
      const inRange = r2 >= n.r1 && r1 <= n.r2 && c2 >= n.c1 && c1 <= n.c2;
      const isActive = this.active.r >= r1 && this.active.r <= r2 && this.active.c >= c1 && this.active.c <= c2;
      td.classList.toggle('inrange', inRange && !(n.r1 === n.r2 && n.c1 === n.c2));
      td.classList.toggle('sel', isActive || (inRange && n.r1 !== n.r2 && n.c1 !== n.c2 && r === n.r1 && c === n.c1));
    });
    const rowHead = qsa('.row-head', this.grid);
    rowHead.forEach(th => th.classList.toggle('row-active', Number(th.dataset.r) >= n.r1 && Number(th.dataset.r) <= n.r2));
    qsa('.col-head', this.grid).forEach(th => th.classList.toggle('col-active', Number(th.dataset.c) >= n.c1 && Number(th.dataset.c) <= n.c2));
    this.nameBox.textContent = rangeText(this.sel);
    const cell = getCell(this.sheet, this.active.r, this.active.c) || {};
    if (document.activeElement !== this.formulaInput && !this.editing) this.formulaInput.value = cell.f ? '=' + cell.f : (cell.v != null ? String(cell.v) : '');
    this.shell.updateRibbonState(this.ribbonState());
    this.updateStatus();
  }

  ribbonState() {
    const st = this.activeStyle();
    return {
      bold: !!st.b, italic: !!st.i, underline: !!st.u, strike: !!st.st,
      'align-left': st.align === 'left', 'align-center': st.align === 'center', 'align-right': st.align === 'right',
      wrap: !!st.wrap,
    };
  }

  activeStyle() {
    const cell = getCell(this.sheet, this.active.r, this.active.c);
    return this.effectiveStyle(this.active.r, this.active.c, (cell && cell.style) || {});
  }

  effectiveStyle(r, c, base) {
    const style = { ...(base || {}) };
    const v = this.values ? this.values[keyOf(r, c)] : getCell(this.sheet, r, c)?.v;
    for (const rule of this.sheet.conditional || []) {
      const n = normalizeRange(parseRange(rule.range));
      if (!n || r < n.r1 || r > n.r2 || c < n.c1 || c > n.c2) continue;
      let hit = false;
      if (rule.type === 'greater') hit = Number(v) > Number(rule.value);
      else if (rule.type === 'less') hit = Number(v) < Number(rule.value);
      else if (rule.type === 'equal') hit = String(v) === String(rule.value);
      else if (rule.type === 'contains') hit = String(v ?? '').includes(String(rule.value ?? ''));
      if (hit) Object.assign(style, rule.style || {});
    }
    return style;
  }

  validateCell(r, c, text) {
    for (const rule of this.sheet.validations || []) {
      const n = normalizeRange(parseRange(rule.range));
      if (!n || r < n.r1 || r > n.r2 || c < n.c1 || c > n.c2) continue;
      const values = Array.isArray(rule.values) ? rule.values : [];
      if (rule.type === 'list' && values.length && text.trim() !== '' && !values.includes(text.trim())) {
        this.shell.toast('此单元格只允许：' + values.join(' / '), 'warn');
        return false;
      }
    }
    return true;
  }

  updateStatus() {
    const n = normalizeRange(this.sel);
    const nums = [];
    for (let r = n.r1; r <= n.r2; r++) for (let c = n.c1; c <= n.c2; c++) {
      const v = this.values[keyOf(r, c)];
      if (typeof v === 'number' && Number.isFinite(v)) nums.push(v);
    }
    const sum = nums.reduce((a, b) => a + b, 0);
    let left = '<span class="st-item">就绪</span>';
    if (nums.length) {
      left += '<span class="st-sep"></span><span class="st-item">平均值: ' + fmtNum(sum / nums.length) + '</span>';
      left += '<span class="st-item">计数: ' + nums.length + '</span>';
      left += '<span class="st-item">求和: ' + fmtNum(sum) + '</span>';
    }
    left += '<span class="st-sep"></span><span class="st-item">' + this.payload.sheets.length + ' 个工作表</span>';
    this.shell.setStatusLeft(left);
  }

  /* ---------------- 事件 ---------------- */
  bind() {
    this.gridWrap.addEventListener('mousedown', (ev) => {
      const td = ev.target.closest('td.cell');
      if (td) {
        if (this.editing) this.commitEdit(this.editing.input.value);
        const r = Number(td.dataset.r), c = Number(td.dataset.c);
        this.selectCell(r, c, ev.shiftKey);
        this.startDrag(r, c);
        ev.preventDefault();
        return;
      }
      const col = ev.target.closest('th.col-head');
      if (col) {
        const c = Number(col.dataset.c);
        this.sel = { r1: 0, c1: c, r2: ROWS - 1, c2: c }; this.active = { r: 0, c }; this.updateSelection();
        return;
      }
      const row = ev.target.closest('th.row-head');
      if (row) {
        const r = Number(row.dataset.r);
        this.sel = { r1: r, c1: 0, r2: r, c2: COLS - 1 }; this.active = { r, c: 0 }; this.updateSelection();
        return;
      }
      if (ev.target.closest('th.corner')) {
        this.sel = { r1: 0, c1: 0, r2: ROWS - 1, c2: COLS - 1 }; this.active = { r: 0, c: 0 }; this.updateSelection();
      }
    });
    this.gridWrap.addEventListener('dblclick', (ev) => {
      const td = ev.target.closest('td.cell');
      if (td) { this.selectCell(Number(td.dataset.r), Number(td.dataset.c)); this.beginEdit(); }
    });
    this.gridWrap.addEventListener('keydown', (ev) => this.onGridKey(ev));
    this.gridWrap.addEventListener('paste', (ev) => this.onPaste(ev));
    this.gridWrap.addEventListener('copy', (ev) => this.onCopy(ev));
    this.gridWrap.addEventListener('cut', (ev) => { this.onCopy(ev); this.clearContents(); });
    this.formulaInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); this.commitFormulaBar(); }
      else if (ev.key === 'Escape') { ev.preventDefault(); this.updateSelection(); this.gridWrap.focus(); }
    });
    this.nameBox.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const text = this.nameBox.textContent.trim();
      const rg = parseRange(text); const ref = parseRef(text);
      if (rg) this.selectRange(rg);
      else if (ref) this.selectCell(ref.r, ref.c);
      else this.updateSelection();
      this.gridWrap.focus();
    });
    this.nameBox.addEventListener('blur', () => this.updateSelection());
    this.nameBox.contentEditable = 'true';
    // 列宽拖动
    this.grid.addEventListener('mousedown', (ev) => {
      const th = ev.target.closest('th.col-head');
      if (!th || !this.atRightEdge(ev, th)) return;
      ev.preventDefault();
      const c = Number(th.dataset.c);
      const startX = ev.clientX;
      const startW = this.sheet.colWidths[colName(c)] || DEFAULT_COL_WIDTH;
      const move = (e) => {
        const w = Math.max(32, startW + e.clientX - startX);
        this.sheet.colWidths[colName(c)] = w;
        const col = this.grid.querySelectorAll('colgroup col')[c + 1];
        if (col) col.style.width = w + 'px';
      };
      const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); this._save(); };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    this.sheetBar.addEventListener('click', (ev) => this.onSheetBar(ev));
    this.sheetBar.addEventListener('dblclick', (ev) => {
      const tab = ev.target.closest('[data-sheet]');
      if (tab) this.renameSheet(Number(tab.dataset.sheet));
    });
    this.sheetBar.addEventListener('contextmenu', (ev) => {
      const tab = ev.target.closest('[data-sheet]');
      if (!tab) return;
      ev.preventDefault();
      this.sheetMenu(tab, Number(tab.dataset.sheet));
    });
    this.chartsEl.addEventListener('click', (ev) => {
      const close = ev.target.closest('[data-chart-close]');
      if (close) { this.removeChart(close.dataset.chartClose); return; }
    });
  }

  atRightEdge(ev, th) {
    const r = th.getBoundingClientRect();
    return ev.clientX > r.right - 5;
  }

  startDrag(r, c) {
    let moved = false;
    const move = (ev) => {
      const el = document.elementFromPoint(ev.clientX, ev.clientY);
      const td = el && el.closest ? el.closest('td.cell') : null;
      if (td) {
        const rr = Number(td.dataset.r), cc = Number(td.dataset.c);
        if (rr !== this.sel.r2 || cc !== this.sel.c2) {
          this.sel.r2 = rr; this.sel.c2 = cc; moved = true; this.updateSelection();
        }
      }
    };
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  }

  selectRange(rg) {
    this.sel = { ...rg };
    this.active = { r: rg.r1, c: rg.c1 };
    this.updateSelection();
    this.gridWrap.focus();
  }

  onGridKey(ev) {
    if (ev.target.tagName === 'INPUT') return;
    const { r, c } = this.active;
    const meta = ev.ctrlKey || ev.metaKey;
    if (meta) {
      const k = ev.key.toLowerCase();
      if (k === 'c') { ev.preventDefault(); this.copySelection(); return; }
      if (k === 'x') { ev.preventDefault(); this.copySelection(); this.clearContents(); return; }
      if (k === 'v') { ev.preventDefault(); this.pasteFromClipboard(); return; }
      if (k === 's') { ev.preventDefault(); this.save(false); return; }
      if (k === 'b') { ev.preventDefault(); this.exec('bold'); return; }
      if (k === 'i') { ev.preventDefault(); this.exec('italic'); return; }
      if (k === 'u') { ev.preventDefault(); this.exec('underline'); return; }
      if (k === 'z') { ev.preventDefault(); this.undo(); return; }
      if (k === 'y') { ev.preventDefault(); this.redo(); return; }
      if (k === 'a') { ev.preventDefault(); this.exec('select-all'); return; }
      if (k === 'f') { ev.preventDefault(); this.exec('find'); return; }
      if (k === '1') { ev.preventDefault(); this.exec('format-cells', null, this.gridWrap); return; }
    }
    if (ev.key === 'ArrowUp') { ev.preventDefault(); this.selectCell(r - 1, c, ev.shiftKey); return; }
    if (ev.key === 'ArrowDown') { ev.preventDefault(); this.selectCell(r + 1, c, ev.shiftKey); return; }
    if (ev.key === 'ArrowLeft') { ev.preventDefault(); this.selectCell(r, c - 1, ev.shiftKey); return; }
    if (ev.key === 'ArrowRight') { ev.preventDefault(); this.selectCell(r, c + 1, ev.shiftKey); return; }
    if (ev.key === 'Tab') { ev.preventDefault(); this.selectCell(r, c + (ev.shiftKey ? -1 : 1)); return; }
    if (ev.key === 'Enter' && !this.editing) { ev.preventDefault(); this.selectCell(r + (ev.shiftKey ? -1 : 1), c); return; }
    if (ev.key === 'F2') { ev.preventDefault(); this.beginEdit(); return; }
    if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); this.clearContents(); return; }
    if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) { ev.preventDefault(); this.beginEdit(ev.key); }
  }

  /* ---------------- 编辑 ---------------- */
  beginEdit(initial = null) {
    if (this.editing) return;
    const { r, c } = this.active;
    const td = this.cellEl(r, c);
    if (!td) return;
    const cell = getCell(this.sheet, r, c) || {};
    const raw = cell.f ? '=' + cell.f : (cell.v != null ? String(cell.v) : '');
    td.classList.add('editing');
    td.textContent = '';
    const input = h('input', { class: 'cell-edit', spellcheck: 'false', value: initial != null ? initial : raw });
    td.appendChild(input);
    this.editing = { input, r, c };
    input.addEventListener('input', () => { this.formulaInput.value = input.value; });
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); this.commitEdit(input.value, 'down'); }
      else if (ev.key === 'Tab') { ev.preventDefault(); this.commitEdit(input.value, ev.shiftKey ? 'left' : 'right'); }
      else if (ev.key === 'Escape') { ev.preventDefault(); this.cancelEdit(); }
    });
    input.addEventListener('blur', () => { if (this.editing && this.editing.input === input) this.commitEdit(input.value); });
    input.focus();
    if (initial == null) input.select();
    else input.setSelectionRange(input.value.length, input.value.length);
  }

  commitEdit(value, move = null) {
    if (!this.editing) return;
    const { r, c } = this.editing;
    const input = this.editing.input;
    this.editing = null;
    const td = this.cellEl(r, c);
    if (td) { td.classList.remove('editing'); td.textContent = ''; }
    this.pushUndo();
    const text = String(value == null ? '' : value);
    if (!this.validateCell(r, c, text)) { this.refreshValues(); this.selectCell(r, c); return; }
    if (text.trim().startsWith('=')) {
      setCell(this.sheet, r, c, { f: text.trim().slice(1) });
    } else if (text === '') {
      setCell(this.sheet, r, c, { v: '' });
    } else {
      const n = Number(text.replace(/,/g, ''));
      setCell(this.sheet, r, c, { v: Number.isFinite(n) && text.trim() !== '' && !/^0\d/.test(text.trim()) && !/[A-Za-z\u4e00-\u9fa5]/.test(text) ? n : text });
    }
    this.refreshValues();
    if (move === 'down') this.selectCell(r + 1, c);
    else if (move === 'right') this.selectCell(r, c + 1);
    else if (move === 'left') this.selectCell(r, c - 1);
    else this.selectCell(r, c);
    this.gridWrap.focus();
    this._save();
  }

  cancelEdit() {
    if (!this.editing) return;
    const { r, c } = this.editing;
    this.editing = null;
    const td = this.cellEl(r, c);
    if (td) { td.classList.remove('editing'); td.textContent = displayCell(this.sheet, r, c, this.values); }
    this.gridWrap.focus();
  }

  commitFormulaBar() {
    const value = this.formulaInput.value;
    this.pushUndo();
    const { r, c } = this.active;
    if (String(value).trim().startsWith('=')) setCell(this.sheet, r, c, { f: String(value).trim().slice(1) });
    else {
      const n = Number(String(value).replace(/,/g, ''));
      setCell(this.sheet, r, c, { v: String(value) === '' ? '' : (Number.isFinite(n) && String(value).trim() !== '' ? n : value) });
    }
    this.refreshValues(); this.selectCell(r, c); this._save();
  }

  clearContents() {
    this.pushUndo();
    const n = normalizeRange(this.sel);
    for (let r = n.r1; r <= n.r2; r++) for (let c = n.c1; c <= n.c2; c++) clearCell(this.sheet, r, c);
    this.refreshValues(); this._save();
  }

  onCopy(ev) {
    const text = this.selectionTsv();
    if (ev && ev.clipboardData) { ev.preventDefault(); ev.clipboardData.setData('text/plain', text); }
    else this.copySelection();
  }
  copySelection() {
    const text = this.selectionTsv();
    navigator.clipboard.writeText(text).then(() => this.shell.toast('已复制')).catch(() => this.shell.toast('浏览器拒绝写入剪贴板', 'warn'));
  }
  selectionTsv() {
    const n = normalizeRange(this.sel);
    const lines = [];
    for (let r = n.r1; r <= n.r2; r++) {
      const row = [];
      for (let c = n.c1; c <= n.c2; c++) row.push(displayCell(this.sheet, r, c, this.values));
      lines.push(row.join('\t'));
    }
    return lines.join('\n');
  }
  async pasteFromClipboard() {
    try { const text = await navigator.clipboard.readText(); this.applyPaste(text); }
    catch (_) { this.shell.toast('无法读取剪贴板；请使用 Ctrl+V 或右键粘贴', 'warn'); }
  }
  onPaste(ev) {
    const text = ev.clipboardData && ev.clipboardData.getData('text/plain');
    if (text == null) return;
    ev.preventDefault();
    this.applyPaste(text);
  }
  applyPaste(text) {
    const rows = String(text).replace(/\r/g, '').split('\n');
    this.pushUndo();
    const { r, c } = this.active;
    rows.forEach((line, ri) => {
      const cols = line.split('\t');
      cols.forEach((raw, ci) => {
        const rr = r + ri, cc = c + ci;
        if (rr >= ROWS || cc >= COLS) return;
        if (raw.trim().startsWith('=')) setCell(this.sheet, rr, cc, { f: raw.trim().slice(1) });
        else {
          const n = Number(raw.replace(/,/g, ''));
          setCell(this.sheet, rr, cc, { v: raw === '' ? '' : (Number.isFinite(n) && raw.trim() !== '' ? n : raw) });
        }
      });
    });
    this.refreshValues(); this._save();
  }

  /* ---------------- 样式与结构 ---------------- */
  applyStyle(patch) {
    this.pushUndo();
    const n = normalizeRange(this.sel);
    for (let r = n.r1; r <= n.r2; r++) for (let c = n.c1; c <= n.c2; c++) {
      const cell = this.sheet.cells[keyOf(r, c)] || {};
      const style = { ...(cell.style || {}), ...patch };
      for (const [k, v] of Object.entries(patch)) if (v == null) delete style[k];
      setCell(this.sheet, r, c, { style });
    }
    this.refreshValues(); this._save();
  }
  toggleStyle(key) {
    const st = this.activeStyle();
    const all = this.selectedCells().every(cell => cell && cell.style && cell.style[key]);
    this.applyStyle({ [key]: all ? null : true });
  }
  selectedCells() {
    const n = normalizeRange(this.sel); const out = [];
    for (let r = n.r1; r <= n.r2; r++) for (let c = n.c1; c <= n.c2; c++) out.push(getCell(this.sheet, r, c));
    return out;
  }

  conditionalDialog() {
    const used = usedRange(this.sheet);
    const defRange = this.sel && rangeText(this.sel) !== 'A1' ? rangeText(this.sel) : (used ? keyOf(used.r1, used.c1) + ':' + keyOf(used.r2, used.c2) : 'A1:A10');
    this.shell.dialog({
      title: '条件格式', wide: false,
      body: '<div class="field"><label>区域</label><div class="grow"><input class="office-input" id="cf-range" value="' + defRange + '" style="width:100%"></div></div>' +
        '<div class="field"><label>条件</label><div class="grow"><select class="office-input" id="cf-type"><option value="greater">大于</option><option value="less">小于</option><option value="equal">等于</option><option value="contains">包含</option></select><input class="office-input" id="cf-val" placeholder="值" style="width:100px"></div></div>' +
        '<div class="field"><label>填充</label><div class="grow"><input type="color" id="cf-bg" value="#fff2cc"><label style="margin-left:12px">字体</label><input type="color" id="cf-color" value="#9c0006"></div></div>',
      footer: [{ label: '清除全部', action: () => { this.sheet.conditional = []; this.renderGrid(); this._save(); return false; } }, { label: '取消' }, { label: '添加', primary: true, action: (d) => {
        const n = normalizeRange(parseRange(qs('#cf-range', d.el).value));
        if (!n) { this.shell.toast('区域无效', 'warn'); return; }
        this.sheet.conditional = this.sheet.conditional || [];
        this.sheet.conditional.push({ range: qs('#cf-range', d.el).value, type: qs('#cf-type', d.el).value, value: qs('#cf-val', d.el).value, style: { bg: qs('#cf-bg', d.el).value, color: qs('#cf-color', d.el).value } });
        this.renderGrid(); this._save(); this.shell.toast('已添加条件格式');
      } }]
    });
  }

  validationDialog() {
    const used = usedRange(this.sheet);
    const defRange = this.sel && rangeText(this.sel) !== 'A1' ? rangeText(this.sel) : (used ? keyOf(used.r1, used.c1) + ':' + keyOf(used.r2, used.c2) : 'A1:A10');
    this.shell.dialog({
      title: '数据验证', wide: false,
      body: '<div class="field"><label>区域</label><div class="grow"><input class="office-input" id="dv-range" value="' + defRange + '" style="width:100%"></div></div>' +
        '<div class="field"><label>允许值</label><div class="grow"><select class="office-input" id="dv-type"><option value="list">序列</option></select><input class="office-input" id="dv-values" placeholder="用英文逗号分隔，如 是,否" style="width:100%"></div></div>' +
        '<p class="hint">编辑单元格时校验；不在序列中的值会被拒绝。</p>',
      footer: [{ label: '清除全部', action: () => { this.sheet.validations = []; this._save(); return false; } }, { label: '取消' }, { label: '添加', primary: true, action: (d) => {
        const n = normalizeRange(parseRange(qs('#dv-range', d.el).value));
        const values = String(qs('#dv-values', d.el).value || '').split(',').map(x => x.trim()).filter(Boolean);
        if (!n || !values.length) { this.shell.toast('区域或允许值无效', 'warn'); return; }
        this.sheet.validations = this.sheet.validations || [];
        this.sheet.validations.push({ range: qs('#dv-range', d.el).value, type: 'list', values });
        this._save(); this.shell.toast('已添加数据验证');
      } }]
    });
  }

  pivotDialog() {
    const used = usedRange(this.sheet);
    if (!used) { this.shell.toast('没有可汇总的数据', 'warn'); return; }
    this.shell.dialog({
      title: '插入数据透视表', wide: false,
      body: '<div class="field"><label>数据区域</label><div class="grow"><input class="office-input" id="pv-range" value="' + keyOf(used.r1, used.c1) + ':' + keyOf(used.r2, used.c2) + '" style="width:100%"></div></div>' +
        '<div class="field"><label>行标签列</label><div class="grow"><input class="office-input" id="pv-row" value="' + colName(used.c1) + '" maxlength="3" style="width:70px"></div></div>' +
        '<div class="field"><label>数值列</label><div class="grow"><input class="office-input" id="pv-val" value="' + colName(used.c2) + '" maxlength="3" style="width:70px"></div></div>' +
        '<div class="field"><label>汇总方式</label><div class="grow"><select class="office-input" id="pv-agg"><option value="sum">求和</option><option value="count">计数</option><option value="avg">平均值</option></select></div></div>' +
        '<p class="hint">第一行按表头处理；生成新的「数据透视表」工作表（静态快照，不随源数据自动刷新）。</p>',
      footer: [{ label: '取消' }, { label: '生成', primary: true, action: (d) => {
        const n = normalizeRange(parseRange(qs('#pv-range', d.el).value));
        const rc = colIndex(String(qs('#pv-row', d.el).value || '').toUpperCase());
        const vc = colIndex(String(qs('#pv-val', d.el).value || '').toUpperCase());
        const agg = qs('#pv-agg', d.el).value;
        if (!n || rc < 0 || vc < 0) { this.shell.toast('区域或列无效', 'warn'); return; }
        const groups = new Map();
        for (let r = n.r1 + 1; r <= n.r2; r++) {
          const label = String(displayCell(this.sheet, r, rc, this.values) || '').trim() || '（空白）';
          const raw = this.values[keyOf(r, vc)];
          const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
          const g = groups.get(label) || { sum: 0, count: 0 };
          g.sum += num; g.count += 1; groups.set(label, g);
        }
        const cells = {};
        const titles = { sum: '求和项', count: '计数项', avg: '平均值项' };
        cells.A1 = { v: '行标签', style: { b: true, bg: '#d9e2f3' } };
        cells.B1 = { v: titles[agg], style: { b: true, bg: '#d9e2f3' } };
        let out = 2;
        const sorted = Array.from(groups.entries()).sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'zh'));
        for (const item of sorted) {
          const label = item[0], g = item[1];
          cells['A' + out] = { v: label };
          cells['B' + out] = { v: agg === 'sum' ? Number(g.sum.toFixed(6)) : agg === 'avg' ? Number((g.sum / Math.max(1, g.count)).toFixed(6)) : g.count };
          out++;
        }
        const sh = { id: 'sh-' + Date.now().toString(36), name: '数据透视表', color: '#217346', cells, colWidths: { A: 140, B: 110 }, rowHeights: {}, charts: [], merges: [], hiddenRows: [], freeze: false, showGrid: true };
        this.pushUndo(); this.payload.sheets.push(sh); this.sheetIndex = this.payload.sheets.length - 1;
        this.renderGrid(); this.renderSheetBar(); this.selectCell(0, 0); this._save();
        this.shell.toast('已生成数据透视表：' + groups.size + ' 个分组');
      } }]
    });
  }

  filterDialog() {
    const used = usedRange(this.sheet);
    const colValue = colName(this.active.c);
    this.shell.dialog({
      title: '筛选', wide: false,
      body: '<div class="field"><label>列</label><div class="grow"><input class="office-input" id="flt-col" value="' + colValue + '" maxlength="3" style="width:70px"></div></div>' +
        '<div class="field"><label>包含</label><div class="grow"><input class="office-input" id="flt-val" placeholder="留空 = 非空" style="width:100%"></div></div>' +
        '<p class="hint">在数据区域从第 ' + (used ? used.r1 + 2 : 2) + ' 行开始筛选；表头保留。</p>',
      footer: [{ label: '取消' }, { label: '应用', primary: true, action: (d) => {
        const letter = String(qs('#flt-col', d.el).value || colValue).toUpperCase();
        const ci = colIndex(letter);
        const needle = String(qs('#flt-val', d.el).value || '').trim();
        const cur = usedRange(this.sheet);
        if (!cur || ci < 0) { this.shell.toast('没有可筛选的数据', 'warn'); return; }
        const hidden = [];
        for (let r = cur.r1 + 1; r <= cur.r2; r++) {
          const text = String(displayCell(this.sheet, r, ci, this.values));
          if (needle ? !text.toLowerCase().includes(needle.toLowerCase()) : text.trim() === '') hidden.push(r);
        }
        this.pushUndo(); this.sheet.hiddenRows = hidden; this.renderGrid(); this._save();
        this.shell.toast('已隐藏 ' + hidden.length + ' 行');
      } }]
    });
  }

  clearFilter() {
    this.pushUndo(); this.sheet.hiddenRows = []; this.renderGrid(); this._save(); this.shell.toast('已清除筛选');
  }

  freezeMenu(anchor) {
    const set = (rows, cols) => { this.pushUndo(); this.sheet.freeze = rows || cols ? { rows, cols } : null; this.renderGrid(); this._save(); this.shell.toast(rows || cols ? '已冻结窗格' : '已取消冻结'); };
    this.shell.menu(anchor, [
      { label: '冻结首行', icon: 'freeze', action: () => set(1, 0) },
      { label: '冻结首列', icon: 'freeze', action: () => set(0, 1) },
      { label: '冻结首行和首列', icon: 'freeze', action: () => set(1, 1) },
      { label: '冻结前两行', icon: 'freeze', action: () => set(2, 0) },
      { sep: true },
      { label: '取消冻结', icon: 'clear', action: () => set(0, 0) },
    ]);
  }

  mergeSelection() {
    const n = normalizeRange(this.sel);
    if (n.r1 === n.r2 && n.c1 === n.c2) { this.shell.toast('先选择两个或更多单元格', 'warn'); return; }
    this.pushUndo();
    this.sheet.merges = (this.sheet.merges || []).filter(m => m.r2 < n.r1 || m.r1 > n.r2 || m.c2 < n.c1 || m.c1 > n.c2);
    for (let r = n.r1; r <= n.r2; r++) for (let c = n.c1; c <= n.c2; c++) {
      if (r === n.r1 && c === n.c1) continue;
      clearCell(this.sheet, r, c);
    }
    this.sheet.merges.push({ r1: n.r1, c1: n.c1, r2: n.r2, c2: n.c2 });
    this.sel = { r1: n.r1, c1: n.c1, r2: n.r2, c2: n.c2 }; this.active = { r: n.r1, c: n.c1 };
    this.renderGrid(); this._save(); this.shell.toast('已合并单元格');
  }

  unmergeSelection() {
    const n = normalizeRange(this.sel);
    const before = (this.sheet.merges || []).length;
    if (!before) { this.shell.toast('当前没有合并单元格', 'warn'); return; }
    this.pushUndo();
    this.sheet.merges = (this.sheet.merges || []).filter(m => m.r2 < n.r1 || m.r1 > n.r2 || m.c2 < n.c1 || m.c1 > n.c2);
    this.renderGrid(); this._save(); this.shell.toast(before === this.sheet.merges.length ? '所选区域没有合并单元格' : '已取消合并');
  }

  insertRows() {
    this.pushUndo();
    const at = this.active.r;
    const cells = {};
    for (const [k, v] of Object.entries(this.sheet.cells)) {
      const p = parseRef(k); if (!p) continue;
      cells[p.r >= at ? keyOf(p.r + 1, p.c) : k] = v;
    }
    this.sheet.cells = cells;
    this.sheet.merges = (this.sheet.merges || []).map(m => {
      const next = { ...m };
      if (m.r1 >= at) { next.r1++; next.r2++; }
      else if (m.r2 >= at) next.r2++;
      return next;
    });
    this.renderGrid(); this._save();
  }
  deleteRows() {
    this.pushUndo();
    const at = this.active.r;
    const cells = {};
    for (const [k, v] of Object.entries(this.sheet.cells)) {
      const p = parseRef(k); if (!p) continue;
      if (p.r === at) continue;
      cells[p.r > at ? keyOf(p.r - 1, p.c) : k] = v;
    }
    this.sheet.cells = cells;
    this.sheet.merges = (this.sheet.merges || []).map(m => {
      const next = { ...m };
      if (m.r1 > at) { next.r1--; next.r2--; }
      else if (m.r2 >= at) next.r2--;
      return next;
    }).filter(m => m.r2 >= m.r1 && m.c2 >= m.c1);
    this.renderGrid(); this._save();
  }
  insertCols() {
    this.pushUndo();
    const at = this.active.c;
    const cells = {};
    for (const [k, v] of Object.entries(this.sheet.cells)) {
      const p = parseRef(k); if (!p) continue;
      cells[p.c >= at ? keyOf(p.r, p.c + 1) : k] = v;
    }
    this.sheet.cells = cells;
    this.sheet.merges = (this.sheet.merges || []).map(m => {
      const next = { ...m };
      if (m.c1 >= at) { next.c1++; next.c2++; }
      else if (m.c2 >= at) next.c2++;
      return next;
    });
    this.renderGrid(); this._save();
  }
  deleteCols() {
    this.pushUndo();
    const at = this.active.c;
    const cells = {};
    for (const [k, v] of Object.entries(this.sheet.cells)) {
      const p = parseRef(k); if (!p) continue;
      if (p.c === at) continue;
      cells[p.c > at ? keyOf(p.r, p.c - 1) : k] = v;
    }
    this.sheet.cells = cells;
    this.sheet.merges = (this.sheet.merges || []).map(m => {
      const next = { ...m };
      if (m.c1 > at) { next.c1--; next.c2--; }
      else if (m.c2 >= at) next.c2--;
      return next;
    }).filter(m => m.r2 >= m.r1 && m.c2 >= m.c1);
    this.renderGrid(); this._save();
  }

  autoSum() {
    const n = normalizeRange(this.sel);
    let range;
    if (n.r1 !== n.r2 || n.c1 !== n.c2) range = keyOf(n.r1, n.c1) + ':' + keyOf(n.r2, n.c2);
    else {
      let top = n.r1 - 1;
      while (top >= 0 && typeof this.values[keyOf(top, n.c1)] === 'number') top--;
      range = keyOf(top + 1, n.c1) + ':' + keyOf(n.r1 - 1, n.c1);
      if (top + 1 > n.r1 - 1) range = keyOf(0, n.c1) + ':' + keyOf(n.r1, n.c1);
    }
    this.pushUndo();
    setCell(this.sheet, n.r2 + 1, n.c1, { f: 'SUM(' + range + ')' });
    this.refreshValues(); this.selectCell(n.r2 + 1, n.c1); this._save();
  }

  sortSelection(desc = false) {
    const n = normalizeRange(this.sel);
    if (n.r2 <= n.r1) return;
    this.pushUndo();
    const rows = [];
    for (let r = n.r1; r <= n.r2; r++) {
      const row = [];
      for (let c = n.c1; c <= n.c2; c++) row.push(this.sheet.cells[keyOf(r, c)] || null);
      rows.push(row);
    }
    rows.sort((a, b) => {
      const val = (row) => row[0] ? (row[0].v != null ? row[0].v : row[0].f != null ? row[0].f : '') : '';
      const cmp = String(val(a)).localeCompare(String(val(b)), 'zh-CN', { numeric: true });
      return desc ? -cmp : cmp;
    });
    rows.forEach((row, ri) => row.forEach((cell, ci) => {
      const k = keyOf(n.r1 + ri, n.c1 + ci);
      if (cell) this.sheet.cells[k] = cell; else delete this.sheet.cells[k];
    }));
    this.renderGrid(); this._save();
  }

  /* ---------------- 图表 ---------------- */
  insertChart(type) {
    let range = rangeText(this.sel);
    if (range.indexOf(':') < 0) {
      const used = usedRange(this.sheet);
      if (used) range = keyOf(used.r1, used.c1) + ':' + keyOf(used.r2, used.c2);
    }
    const n = normalizeRange(parseRange(range));
    const chart = { id: 'chart-' + Date.now().toString(36), type, range, x: 420 + this.sheet.charts.length * 26, y: 64 + this.sheet.charts.length * 26, w: 420, h: 250, title: type === 'pie' ? '饼图' : type === 'line' ? '折线图' : '柱形图' };
    this.sheet.charts.push(chart);
    this.renderCharts(); this._save();
    this.shell.toast('已插入图表：' + chart.title);
  }

  renderCharts() {
    if (!this.chartsEl) return;
    this.chartsEl.innerHTML = '';
    for (const chart of this.sheet.charts) {
      const el = h('div', { class: 'excel-chart', style: 'left:' + chart.x + 'px;top:' + chart.y + 'px;width:' + chart.w + 'px;height:' + chart.h + 'px' });
      const head = h('div', { class: 'chart-head' }, h('b', {}, chart.title || '图表'), h('button', { class: 'chart-close', 'data-chart-close': chart.id, title: '删除图表', html: icon('close', 12) }));
      el.appendChild(head);
      el.insertAdjacentHTML('beforeend', this.chartSvg(chart));
      this.chartsEl.appendChild(el);
      head.addEventListener('mousedown', (ev) => this.dragChart(ev, chart, el));
    }
  }

  chartData(chart) {
    const n = normalizeRange(parseRange(chart.range));
    if (!n) return null;
    const matrix = [];
    for (let r = n.r1; r <= n.r2; r++) {
      const row = [];
      for (let c = n.c1; c <= n.c2; c++) row.push(this.values[keyOf(r, c)]);
      matrix.push(row);
    }
    if (!matrix.length) return null;
    let hasHeader = matrix[0].some(v => typeof v === 'string' && v !== '');
    let firstData = hasHeader ? 1 : 0;
    let hasLabels = matrix.length > firstData && matrix.firstColText !== false && matrix.slice(firstData).every(row => typeof row[0] !== 'number');
    if (matrix.length > firstData + 1) hasLabels = typeof matrix[firstData][0] !== 'number';
    const labels = matrix.slice(firstData).map((row, i) => hasLabels ? String(row[0] ?? '') : String(i + 1));
    const startCol = hasLabels ? 1 : 0;
    const series = [];
    for (let c = startCol; c < matrix[0].length; c++) {
      const data = matrix.slice(firstData).map(row => typeof row[c] === 'number' ? row[c] : 0);
      if (data.some(v => v !== 0)) {
        series.push({ name: hasHeader ? String(matrix[0][c] ?? ('系列 ' + (c + 1))) : ('系列 ' + (c + 1)), data, color: SERIES_COLORS[series.length % SERIES_COLORS.length] });
      }
    }
    return { labels, series };
  }

  chartSvg(chart) {
    const data = this.chartData(chart);
    if (!data || !data.series.length) return '<div class="muted" style="padding:24px;text-align:center">选择包含数字的区域后再插入图表。</div>';
    const W = 400, H = 205, left = 44, right = 10, top = 12, bottom = 28;
    const pw = W - left - right, ph = H - top - bottom;
    let inner = '';
    if (chart.type === 'pie') {
      const vals = data.series[0].data;
      const total = vals.reduce((a, b) => a + Math.abs(b), 0) || 1;
      let angle = -Math.PI / 2;
      const cx = 130, cy = 92, rr = 68;
      vals.forEach((v, i) => {
        const frac = Math.abs(v) / total;
        const a2 = angle + frac * Math.PI * 2;
        const p1 = [cx + rr * Math.cos(angle), cy + rr * Math.sin(angle)];
        const p2 = [cx + rr * Math.cos(a2), cy + rr * Math.sin(a2)];
        inner += '<path d="M' + cx + ',' + cy + ' L' + p1[0].toFixed(1) + ',' + p1[1].toFixed(1) + ' A' + rr + ',' + rr + ' 0 ' + (frac > 0.5 ? 1 : 0) + ' 1 ' + p2[0].toFixed(1) + ',' + p2[1].toFixed(1) + ' Z" fill="' + SERIES_COLORS[i % SERIES_COLORS.length] + '" stroke="#fff" stroke-width="1"/>';
        angle = a2;
      });
      inner += '<circle cx="' + cx + '" cy="' + cy + '" r="28" fill="#fff"/>';
      inner += '<text x="' + cx + '" y="' + (cy + 3) + '" text-anchor="middle" font-size="10" fill="#605e5c">' + fmtNum(total) + '</text>';
      data.labels.forEach((label, i) => {
        if (i > 6) return;
        const y = 25 + i * 17;
        inner += '<rect x="245" y="' + (y - 8) + '" width="8" height="8" fill="' + SERIES_COLORS[i % SERIES_COLORS.length] + '"/><text x="259" y="' + (y - 1) + '" font-size="9" fill="#323130">' + esc(String(label).slice(0, 12)) + '</text><text x="392" y="' + (y - 1) + '" font-size="9" fill="#605e5c" text-anchor="end">' + fmtNum(vals[i]) + '</text>';
      });
      return '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">' + inner + '</svg>';
    }
    const all = data.series.flatMap(s => s.data);
    const max = Math.max(1, ...all), min = Math.min(0, ...all);
    const yOf = (v) => top + ph - ((v - min) / (max - min || 1)) * ph;
    for (let i = 0; i <= 4; i++) {
      const v = min + (max - min) * i / 4;
      const y = yOf(v);
      inner += '<line x1="' + left + '" y1="' + y.toFixed(1) + '" x2="' + (W - right) + '" y2="' + y.toFixed(1) + '" stroke="#e1dfdd"/>';
      inner += '<text x="' + (left - 5) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end" font-size="8" fill="#8a8886">' + fmtCompact(v) + '</text>';
    }
    const groupW = pw / Math.max(1, data.labels.length);
    if (chart.type === 'line') {
      data.series.forEach((s) => {
        const pts = s.data.map((v, i) => [left + groupW * (i + 0.5), yOf(v)]);
        inner += '<polyline points="' + pts.map(p => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ') + '" fill="none" stroke="' + s.color + '" stroke-width="2"/>';
        pts.forEach(p => { inner += '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="2.4" fill="#fff" stroke="' + s.color + '" stroke-width="1.6"/>'; });
      });
    } else {
      const barW = Math.max(2, (groupW * 0.7) / data.series.length);
      data.series.forEach((s, si) => {
        s.data.forEach((v, i) => {
          const x = left + groupW * i + groupW * 0.15 + si * barW;
          const y = yOf(Math.max(0, v)), hh = Math.abs(yOf(v) - yOf(0));
          inner += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + (barW - 2).toFixed(1) + '" height="' + Math.max(1, hh).toFixed(1) + '" fill="' + s.color + '"/>';
        });
      });
    }
    data.labels.forEach((label, i) => {
      if (data.labels.length > 8 && i % 2) return;
      inner += '<text x="' + (left + groupW * (i + 0.5)).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-size="8" fill="#605e5c">' + esc(String(label).slice(0, 6)) + '</text>';
    });
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">' + inner + '</svg>';
  }

  dragChart(ev, chart, el) {
    ev.preventDefault();
    const sx = ev.clientX, sy = ev.clientY, ox = chart.x, oy = chart.y;
    const move = (e) => {
      chart.x = Math.max(0, ox + e.clientX - sx); chart.y = Math.max(0, oy + e.clientY - sy);
      el.style.left = chart.x + 'px'; el.style.top = chart.y + 'px';
    };
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); this._save(); };
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
  }

  removeChart(id) {
    this.sheet.charts = this.sheet.charts.filter(c => c.id !== id);
    this.renderCharts(); this._save();
  }

  /* ---------------- 工作表 ---------------- */
  renderSheetBar() {
    const tabs = this.payload.sheets.map((s, i) =>
      '<button class="sheet-tab' + (i === this.sheetIndex ? ' on' : '') + '" data-sheet="' + i + '"><span style="width:6px;height:14px;border-radius:1px;background:' + (s.color || '#217346') + ';display:inline-block"></span>' + esc(s.name) + '</button>').join('');
    this.sheetBar.innerHTML = '<div class="sheet-nav"><button class="icon-btn" data-sheet-nav="first" title="第一张工作表">' + icon('back', 13) + '</button><button class="icon-btn" data-sheet-nav="last" title="最后一张工作表">' + icon('forward', 13) + '</button></div>' + tabs + '<button class="sheet-add" data-sheet-add="1" title="新工作表">' + icon('new', 15) + '</button>';
  }

  onSheetBar(ev) {
    const add = ev.target.closest('[data-sheet-add]');
    if (add) { this.addSheet(); return; }
    const nav = ev.target.closest('[data-sheet-nav]');
    if (nav) { this.switchSheet(nav.dataset.sheetNav === 'first' ? 0 : this.payload.sheets.length - 1); return; }
    const tab = ev.target.closest('[data-sheet]');
    if (tab) this.switchSheet(Number(tab.dataset.sheet));
  }

  switchSheet(i) {
    this.sheetIndex = clamp(i, 0, this.payload.sheets.length - 1);
    this.payload.active = this.sheetIndex;
    this.sel = { r1: 0, c1: 0, r2: 0, c2: 0 }; this.active = { r: 0, c: 0 };
    this.renderGrid(); this.renderSheetBar(); this.selectCell(0, 0); this._save();
  }
  addSheet() {
    this.pushUndo();
    const sheet = createSheet('Sheet' + (this.payload.sheets.length + 1), SERIES_COLORS[this.payload.sheets.length % SERIES_COLORS.length]);
    this.payload.sheets.push(sheet);
    this.sheetIndex = this.payload.sheets.length - 1;
    this.renderGrid(); this.renderSheetBar(); this.selectCell(0, 0); this._save();
  }
  renameSheet(i) {
    const name = window.prompt('工作表名称', this.payload.sheets[i].name);
    if (!name) return;
    this.pushUndo(); this.payload.sheets[i].name = name.slice(0, 40); this.renderSheetBar(); this._save();
  }
  deleteSheet(i) {
    if (this.payload.sheets.length <= 1) { this.shell.toast('工作簿至少要保留一张工作表', 'warn'); return; }
    if (!confirm('删除工作表「' + this.payload.sheets[i].name + '」？')) return;
    this.pushUndo(); this.payload.sheets.splice(i, 1); this.sheetIndex = Math.min(i, this.payload.sheets.length - 1); this.renderGrid(); this.renderSheetBar(); this._save();
  }
  sheetMenu(anchor, i) {
    this.shell.menu(anchor, [
      { label: '重命名', icon: 'format', action: () => this.renameSheet(i) },
      { label: '删除', icon: 'trash', danger: true, action: () => this.deleteSheet(i) },
      { sep: true },
      { label: '工作表颜色', icon: 'fillcolor', action: () => this.shell.palette(anchor, SERIES_COLORS, (c) => { this.payload.sheets[i].color = c; this.renderSheetBar(); this._save(); }) },
    ]);
  }

  /* ---------------- 历史 ---------------- */
  pushUndo() {
    this.undoStack.push(JSON.stringify({ sheets: this.payload.sheets, active: this.sheetIndex }));
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack = [];
  }
  undo() {
    if (!this.undoStack.length) return;
    this.redoStack.push(JSON.stringify({ sheets: this.payload.sheets, active: this.sheetIndex }));
    const s = JSON.parse(this.undoStack.pop());
    this.payload.sheets = s.sheets; this.sheetIndex = clamp(s.active, 0, s.sheets.length - 1);
    this.renderGrid(); this.renderSheetBar(); this.updateSelection(); this._save();
  }
  redo() {
    if (!this.redoStack.length) return;
    this.undoStack.push(JSON.stringify({ sheets: this.payload.sheets, active: this.sheetIndex }));
    const s = JSON.parse(this.redoStack.pop());
    this.payload.sheets = s.sheets; this.sheetIndex = clamp(s.active, 0, s.sheets.length - 1);
    this.renderGrid(); this.renderSheetBar(); this.updateSelection(); this._save();
  }

  /* ---------------- 命令 ---------------- */
  exec(cmd, arg, el) {
    switch (cmd) {
      case 'save': return this.save(false);
      case 'undo': return this.undo();
      case 'redo': return this.redo();
      case 'print': return this.print();
      case 'bold': return this.toggleStyle('b');
      case 'italic': return this.toggleStyle('i');
      case 'underline': return this.toggleStyle('u');
      case 'strike': return this.toggleStyle('st');
      case 'font-family': return this.applyStyle({ font: arg });
      case 'font-size': return this.applyStyle({ size: Number(arg) });
      case 'font-color':
        if (!arg) { this.shell.palette(el, COLOR_GRID, (c) => this.exec('font-color', c)); return; }
        return this.applyStyle({ color: arg });
      case 'fill-color':
        if (!arg) { this.shell.palette(el, COLOR_GRID, (c) => this.exec('fill-color', c)); return; }
        return this.applyStyle({ bg: arg });
      case 'align-left': return this.applyStyle({ align: 'left' });
      case 'align-center': return this.applyStyle({ align: 'center' });
      case 'align-right': return this.applyStyle({ align: 'right' });
      case 'wrap': return this.applyStyle({ wrap: !this.activeStyle().wrap });
      case 'merge': return this.mergeSelection();
      case 'unmerge': return this.unmergeSelection();
      case 'number-format': return this.shell.menu(el, NUM_FORMATS.map(([id, name]) => ({ label: name, action: () => this.applyStyle({ numFmt: id }) })));
      case 'currency': return this.applyStyle({ numFmt: 'currency' });
      case 'percent': return this.applyStyle({ numFmt: 'percent' });
      case 'comma': return this.applyStyle({ numFmt: 'comma' });
      case 'increase-decimal': return this.applyStyle({ numFmt: 'decimal1' });
      case 'decrease-decimal': return this.applyStyle({ numFmt: 'integer' });
      case 'borders': return this.shell.menu(el, BORDERS.map(([v, name]) => ({ label: name, action: () => this.applyStyle({ border: v === 'none' ? null : v }) })));
      case 'clear': return this.shell.menu(el, [
        { label: '清除内容', action: () => this.clearContents() },
        { label: '清除格式', action: () => this.applyStyle({ b: null, i: null, u: null, st: null, color: null, bg: null, align: null, numFmt: null, border: null }) },
        { label: '全部清除', action: () => { this.pushUndo(); const n = normalizeRange(this.sel); for (let r=n.r1;r<=n.r2;r++) for (let c=n.c1;c<=n.c2;c++) delete this.sheet.cells[keyOf(r,c)]; this.refreshValues(); this._save(); } },
      ]);
      case 'insert-row': return this.insertRows();
      case 'insert-col': return this.insertCols();
      case 'delete-row': return this.deleteRows();
      case 'delete-col': return this.deleteCols();
      case 'autosum': return this.autoSum();
      case 'sort-asc': return this.sortSelection(false);
      case 'sort-desc': return this.sortSelection(true);
      case 'chart': return this.shell.menu(el, [
        { label: '柱形图', icon: 'chart', action: () => this.insertChart('column') },
        { label: '折线图', icon: 'chart', action: () => this.insertChart('line') },
        { label: '饼图', icon: 'chart', action: () => this.insertChart('pie') },
      ]);
      case 'chart-column': return this.insertChart('column');
      case 'chart-line': return this.insertChart('line');
      case 'chart-pie': return this.insertChart('pie');
      case 'find': return this.findDialog();
      case 'replace': return this.replaceDialog();
      case 'new-sheet': return this.addSheet();
      case 'rename-sheet': return this.renameSheet(this.sheetIndex);
      case 'delete-sheet': return this.deleteSheet(this.sheetIndex);
      case 'select-all': this.sel = { r1: 0, c1: 0, r2: ROWS - 1, c2: COLS - 1 }; this.active = { r: 0, c: 0 }; this.updateSelection(); return;
      case 'zoom-in': return this.setZoom(this.zoom + 10);
      case 'zoom-out': return this.setZoom(this.zoom - 10);
      case 'zoom-reset': return this.setZoom(100);
      case 'freeze': return this.freezeMenu(el);
      case 'filter': return this.filterDialog();
      case 'pivot': return this.pivotDialog();
      case 'conditional': return this.conditionalDialog();
      case 'data-validation': return this.validationDialog();
      case 'clear-filter': return this.clearFilter();
      case 'insert-function': return this.functionDialog();
      case 'format-cells': return this.formatCellsDialog();
      case 'help': return this.shell.help();
      case 'options': return this.shell.openBackstage('options');
      case 'account': return this.shell.openBackstage('account');
      case 'export-csv': return this.exportAs('csv');
      case 'import-csv': return this.importCsvDialog();
      default: return this.shell.toast('「' + cmd + '」尚未实现（已登记在保真度台账）。');
    }
  }

  functionDialog() {
    this.shell.dialog({
      title: '插入函数', wide: false,
      body: '<div class="field"><label>函数</label><div class="grow"><select class="office-input" id="fn-name" style="width:100%">' +
        ['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'IF', 'ROUND', 'VLOOKUP', 'COUNTIF', 'SUMIF', 'TODAY'].map(f => '<option>' + f + '</option>').join('') + '</select></div></div>' +
        '<div class="field"><label>说明</label><div class="grow" id="fn-desc" class="hint">对区域中的数字求和。</div></div>',
      footer: [{ label: '取消' }, { label: '插入', primary: true, action: (d) => {
        const fn = qs('#fn-name', d.el).value;
        this.formulaInput.value = '=' + fn + '(';
        this.formulaInput.focus();
      } }]
    });
  }

  formatCellsDialog() {
    this.shell.dialog({
      title: '设置单元格格式', wide: false,
      body: '<div class="field"><label>数字格式</label><div class="grow"><select class="office-input" id="fc-num" style="width:100%">' + NUM_FORMATS.map(([id, n]) => '<option value="' + id + '">' + n + '</option>').join('') + '</select></div></div>' +
        '<div class="field"><label>对齐</label><div class="grow"><select class="office-input" id="fc-align" style="width:100%"><option value="">常规</option><option value="left">左对齐</option><option value="center">居中</option><option value="right">右对齐</option></select></div></div>' +
        '<div class="field"><label>字体</label><div class="grow"><select class="office-input" id="fc-font" style="width:100%">' + FONTS.map(f => '<option>' + f + '</option>').join('') + '</select><input class="office-input" id="fc-size" type="number" min="8" max="36" value="11" style="width:70px"></div></div>',
      footer: [{ label: '取消' }, { label: '确定', primary: true, action: (d) => {
        const patch = { numFmt: qs('#fc-num', d.el).value, align: qs('#fc-align', d.el).value || null, font: qs('#fc-font', d.el).value, size: Number(qs('#fc-size', d.el).value) || 11 };
        this.applyStyle(patch);
      } }]
    });
  }

  findDialog() {
    this.shell.prompt('查找内容（值或公式）', '', '查找').then((q) => {
      if (!q) return;
      const needle = q.toLowerCase();
      const sheet = this.sheet;
      for (const [k, cell] of Object.entries(sheet.cells)) {
        const text = (cell.f ? '=' + cell.f : String(cell.v ?? '')).toLowerCase();
        if (text.includes(needle)) { const p = parseRef(k); this.selectCell(p.r, p.c); this.shell.toast('找到 ' + k); return; }
      }
      this.shell.toast('没有找到「' + q + '」', 'warn');
    });
  }

  replaceDialog() {
    this.shell.dialog({
      title: '查找和替换', wide: false,
      body: '<div class="field"><label>查找内容</label><div class="grow"><input class="office-input" id="rp-find" style="width:100%"></div></div>' +
        '<div class="field"><label>替换为</label><div class="grow"><input class="office-input" id="rp-to" style="width:100%"></div></div>',
      footer: [{ label: '取消' }, { label: '全部替换', primary: true, action: (d) => {
        const from = qs('#rp-find', d.el).value, to = qs('#rp-to', d.el).value;
        if (!from) return;
        this.pushUndo(); let n = 0;
        for (const [k, cell] of Object.entries(this.sheet.cells)) {
          if (cell.f) continue;
          if (typeof cell.v === 'string' && cell.v.includes(from)) { cell.v = cell.v.split(from).join(to); n++; }
        }
        this.refreshValues(); this._save(); this.shell.toast('已替换 ' + n + ' 处');
      } }]
    });
  }

  importCsvDialog() {
    const input = h('input', { type: 'file', accept: '.xlsx,.xls,.csv,text/csv' });
    this.shell.dialog({
      title: '导入表格', body: h('div', {}, h('p', { style: 'margin:0 0 10px' }, '选择 .xlsx / .csv 文件；将写入当前工作簿（从 A1 开始）。'), input),
      footer: [{ label: '取消' }, { label: '导入', primary: true, action: async () => {
        const file = input.files[0]; if (!file) return false;
        if (/\.xlsx?$/i.test(file.name)) {
          try {
            const res = await importDocument('excel', file);
            this.payload = normalizePayload(res.payload); this.sheetIndex = 0;
            this.doc.name = res.name || this.doc.name;
            this.shell.setDocName(this.doc.name);
            this.renderGrid(); this.renderSheetBar(); this.selectCell(0, 0); this._save();
            this.shell.toast('已导入「' + file.name + '」');
          } catch (err) { this.shell.toast('导入 .xlsx 失败：' + err.message, 'error'); }
          return;
        }
        const text = await file.text();
        const payload = importCsv(text, file.name);
        this.payload = normalizePayload(payload); this.sheetIndex = 0;
        this.renderGrid(); this.renderSheetBar(); this.selectCell(0, 0); this._save();
        this.shell.toast('已导入「' + file.name + '」');
      } }]
    });
  }

  async save(silent = false) {
    this.shell.setSaveState('saving');
    this.payload.active = this.sheetIndex;
    this.payload.zoom = this.zoom;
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
    const name = await this.shell.prompt('工作簿名称', this.doc.name, '另存为');
    if (!name) return;
    try {
      const res = await createDocument(KIND, name, this.payload);
      this.doc = res.document; touchRecent(this.doc); this.shell.setDocName(this.doc.name);
      location.hash = '#/excel/' + this.doc.id;
    } catch (err) { this.shell.toast('另存为失败：' + err.message, 'error'); }
  }

  async close() {
    const ok = await this.save(true);
    if (!ok) { const leave = await this.shell.confirm('工作簿没有保存成功，仍要关闭吗？'); if (!leave) return; }
    location.hash = '#/';
  }

  async newFromTemplate(id) {
    const tpl = TEMPLATES.find(t => t.id === id) || TEMPLATES[0];
    try {
      const res = await createDocument(KIND, tpl.id === 'blank' ? '工作簿1' : tpl.name, createPayload(tpl.id));
      touchRecent(res.document); location.hash = '#/excel/' + res.document.id;
    } catch (err) { this.shell.toast('新建失败：' + err.message, 'error'); }
  }

  async openDoc(id) {
    if (!id) { this.importCsvDialog(); return; }
    if (id === '__recent__') { this.shell.renderBackstage('open', qs('.bs-main', this.shell.backstageEl)); return; }
    try { const res = await getDocument(id); touchRecent(res.document); location.hash = '#/excel/' + res.document.id; }
    catch (_) { this.importCsvDialog(); }
  }

  async loadRecent() {
    try { const res = await listDocuments(KIND); this.recentDocs = (res.documents || []).filter(d => d.id !== this.doc.id); this.shell.recentDocs = this.recentDocs; }
    catch (_) { this.recentDocs = []; }
  }

  print() { this.save(true); setTimeout(() => window.print(), 120); }
  printPreview() {
    const used = usedRange(this.sheet);
    if (!used) return '<p>空工作表。</p>';
    const rows = [];
    for (let r = used.r1; r <= Math.min(used.r2, used.r1 + 18); r++) {
      const cells = [];
      for (let c = used.c1; c <= Math.min(used.c2, used.c1 + 7); c++) cells.push('<td>' + esc(displayCell(this.sheet, r, c, this.values)) + '</td>');
      rows.push('<tr>' + cells.join('') + '</tr>');
    }
    return '<table style="border-collapse:collapse;width:100%">' + rows.join('') + '</table>';
  }
  info() {
    const used = usedRange(this.sheet);
    const formulas = Object.values(this.sheet.cells).filter(c => c.f).length;
    return [
      ['工作簿名称', esc(this.doc.name)],
      ['工作表', String(this.payload.sheets.length)],
      ['当前工作表', esc(this.sheet.name)],
      ['使用区域', used ? rangeText({ r1: used.r1, c1: used.c1, r2: used.r2, c2: used.c2 }) : '（空）'],
      ['公式数量', String(formulas)],
      ['修改时间', fmtDate(this.doc.updated_at)],
      ['格式', 'Office 2019 Excel 网页格式（JSON）'],
    ];
  }
  exports() {
    return [
      { id: 'xlsx', name: 'Excel 工作簿 (.xlsx)', desc: '真正的 Office Open XML 工作簿' },
      { id: 'csv', name: 'CSV (.csv)', desc: '当前工作表的纯文本表格' },
      { id: 'html', name: '网页 (.html)', desc: '保留表格与样式的网页' },
      { id: 'pdf', name: 'PDF（打印）', desc: '调用浏览器打印，选择另存为 PDF' },
    ];
  }
  async exportAs(id) {
    if (id === 'pdf') return this.print();
    if (id === 'xlsx') {
      try {
        const blob = await exportDocument(this.doc.id, 'xlsx');
        download(this.doc.name + '.xlsx', blob);
        this.shell.toast('已导出 .xlsx');
      } catch (err) { this.shell.toast('导出 .xlsx 失败：' + err.message, 'error'); }
      return;
    }
    if (id === 'csv') return download(this.doc.name + '.csv', '\ufeff' + sheetToCsv(this.sheet, this.values), 'text/csv;charset=utf-8');
    if (id === 'html') {
      const used = usedRange(this.sheet);
      let table = '';
      if (used) {
        table = '<table>';
        for (let r = used.r1; r <= used.r2; r++) {
          table += '<tr>';
          for (let c = used.c1; c <= used.c2; c++) { const cell = getCell(this.sheet, r, c); table += '<td style="' + cellCss(cell && cell.style) + '">' + esc(displayCell(this.sheet, r, c, this.values)) + '</td>'; }
          table += '</tr>';
        }
        table += '</table>';
      }
      const html = '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(this.doc.name) + '</title><style>body{font-family:Calibri,"Noto Sans SC",sans-serif;font-size:11pt;padding:24px}table{border-collapse:collapse}td,th{border:1px solid #d4d4d4;padding:3px 6px}</style></head><body><h1>' + esc(this.doc.name) + '</h1>' + table + '</body></html>';
      return download(this.doc.name + '.html', html, 'text/html;charset=utf-8');
    }
  }
  share() { navigator.clipboard.writeText(location.href).then(() => this.shell.toast('链接已复制')).catch(() => this.shell.toast('浏览器拒绝访问剪贴板', 'warn')); }
  setTheme(theme) { this.theme = theme; localStorage.setItem('office2019.theme', theme); this.shell.applyTheme(theme); this.shell.openBackstage('options'); }
  getTheme() { return this.theme; }
  setOption(key, value) { if (key === 'autosave') { localStorage.setItem('office2019.autosave', value ? '1' : '0'); } }
  clearLocal() { localStorage.removeItem('office2019.recent.v1'); this.shell.toast('已清除浏览器本地缓存'); }

  /* ---------------- 后台视图 ---------------- */
  afterBackstage(page, main) {
    if (page === 'new' || page === 'home') {
      main.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-bs-action="new-template"]');
        if (b) this.newFromTemplate(b.dataset.template);
      });
    }
  }
}

/* ---------------- 工具 ---------------- */
function normalizePayload(p) {
  if (!p || !Array.isArray(p.sheets) || !p.sheets.length) return coreCreatePayload('blank');
  p.sheets.forEach(s => {
    if (!s.cells || typeof s.cells !== 'object') s.cells = {};
    if (!s.colWidths) s.colWidths = {};
    if (!s.rowHeights) s.rowHeights = {};
    if (!Array.isArray(s.charts)) s.charts = [];
    if (!Array.isArray(s.merges)) s.merges = [];
    if (!Array.isArray(s.hiddenRows)) s.hiddenRows = [];
    if (!Array.isArray(s.conditional)) s.conditional = [];
    if (!Array.isArray(s.validations)) s.validations = [];
    if (!s.name) s.name = 'Sheet1';
  });
  return p;
}
function styleClasses(style) {
  let out = '';
  if (style.b) out += ' bold';
  if (style.i) out += ' italic';
  if (style.u) out += ' underline';
  if (style.align === 'center') out += ' align-center';
  if (style.align === 'right') out += ' align-right';
  if (style.wrap) out += ' wrap';
  return out;
}
function cellCss(style) {
  if (!style) return '';
  const parts = [];
  if (style.b) parts.push('font-weight:700');
  if (style.i) parts.push('font-style:italic');
  if (style.u) parts.push('text-decoration:underline');
  if (style.st) parts.push('text-decoration:line-through');
  if (style.color) parts.push('color:' + style.color);
  if (style.bg) parts.push('background:' + style.bg);
  if (style.align) parts.push('text-align:' + style.align);
  if (style.font) parts.push('font-family:' + style.font);
  if (style.size) parts.push('font-size:' + style.size + 'px');
  if (style.wrap) parts.push('white-space:normal');
  if (style.border) parts.push('border:' + style.border);
  return parts.join(';');
}
function fmtNum(n) {
  if (!Number.isFinite(n)) return String(n);
  return Math.abs(n) >= 1000 ? n.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : String(Number(n.toFixed(4)));
}
function fmtCompact(n) {
  const a = Math.abs(n);
  if (a >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (a >= 1000) return (n / 1000).toFixed(0) + 'K';
  return String(Math.round(n));
}

export function importCsv(text, name = '导入') {
  const sheet = createSheet(name.replace(/\.[^.]+$/, '').slice(0, 30) || '导入');
  const rows = parseCsv(String(text || ''));
  rows.forEach((row, r) => row.forEach((v, c) => {
    if (v === '') return;
    const n = Number(String(v).replace(/,/g, ''));
    sheet.cells[keyOf(r, c)] = Number.isFinite(n) && String(v).trim() !== '' && !/^0\d/.test(String(v).trim()) ? { v: n } : { v: String(v) };
  }));
  return { schema: 1, sheets: [sheet], active: 0, zoom: 100, showGrid: true, template: 'blank' };
}
function parseCsv(text) {
  const rows = []; let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else {
      if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else if (ch === '\r') { /* skip */ }
      else field += ch;
    }
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function buildTabs() {
  const num = combo('number-format', 'general', NUM_FORMATS.map(([v, l]) => ({ value: v, label: l })), 'mid');
  return [
    { id: 'home', label: '开始', groups: [
      { label: '剪贴板', items: [big('paste', 'paste', '粘贴', { dropdown: true }), col([small('cut', 'cut', '剪切'), small('copy', 'copy', '复制')], [small('format-painter', 'painter', '格式刷')])] },
      { label: '字体', items: [combo('font-family', 'Calibri', FONTS, 'wide'), combo('font-size', '11', SIZES, 'small'), col([small('bold', 'bold', ''), small('italic', 'italic', ''), small('underline', 'underline', ''), small('strike', 'strike', '')]), col([color('font-color', '', '#000000', { icon: 'fontcolor' }), color('fill-color', '', '#ffff00', { icon: 'fillcolor' })]), col([small('borders', 'borders', '边框')])] },
      { label: '对齐方式', items: [col([small('align-left', 'alignleft', ''), small('align-center', 'aligncenter', ''), small('align-right', 'alignright', '')], [small('wrap', 'wrap', '自动换行'), small('merge', 'mergecells', '合并')], [small('unmerge', 'mergecells', '取消合并')])] },
      { label: '数字', items: [num, col([small('currency', 'currency', '¥'), small('percent', 'percent', '%')], [small('comma', 'comma', ','), small('increase-decimal', 'decimals', '.00')]), col([small('decrease-decimal', 'decimals', '.0')])] },
      { label: '样式', items: [big('styles', 'styles', '单元格样式'), big('format-cells', 'format', '格式')] },
      { label: '单元格', items: [big('insert-row', 'insertcells', '插入'), big('delete-row', 'deletecells', '删除'), big('clear', 'eraser', '清除')] },
      { label: '编辑', items: [big('autosum', 'formula', '自动求和'), big('sort-asc', 'sort', '排序'), big('find', 'find', '查找')] }
    ] },
    { id: 'insert', label: '插入', groups: [
      { label: '表格', items: [big('insert-table', 'table', '数据透视表'), big('insert-function', 'formula', '函数')] },
      { label: '图表', items: [big('chart', 'chart', '图表', { dropdown: true }), big('chart-line', 'sparkline', '迷你图')] },
      { label: '插图', items: [big('insert-image', 'image', '图片'), big('insert-shape', 'shapes', '形状')] },
      { label: '链接', items: [big('insert-link', 'link', '链接')] }
    ] },
    { id: 'layout', label: '页面布局', groups: [
      { label: '主题', items: [big('theme', 'theme', '主题'), big('colors', 'colors', '颜色'), big('fonts', 'fonts', '字体')] },
      { label: '页面设置', items: [big('margins', 'margins', '页边距'), big('orientation', 'orientation', '纸张方向'), big('page-size', 'pagesize', '纸张大小')] },
      { label: '缩放', items: [big('zoom-page-width', 'fitpage', '调整为合适大小')] },
      { label: '工作表选项', items: [big('gridlines', 'grid', '网格线'), big('headings', 'headerrow', '标题')] }
    ] },
    { id: 'formulas', label: '公式', groups: [
      { label: '函数库', items: [big('autosum', 'formula', '自动求和'), big('insert-function', 'function', '插入函数')] },
      { label: '定义的名称', items: [big('name-manager', 'tag', '名称管理器')] },
      { label: '公式审核', items: [big('trace', 'crossref', '追踪引用'), big('show-formulas', 'formula', '显示公式')] },
      { label: '计算', items: [big('calc-now', 'refresh', '开始计算')] }
    ] },
    { id: 'data', label: '数据', groups: [
      { label: '排序和筛选', items: [big('sort-asc', 'sort', '排序'), big('filter', 'filter', '筛选'), big('clear-filter', 'clear', '清除')] },
      { label: '数据工具', items: [big('text-to-columns', 'columns', '分列'), big('data-validation', 'checkbox', '数据验证'), big('conditional', 'conditional', '条件格式'), big('pivot', 'pivot', '数据透视表')] },
      { label: '分级显示', items: [big('group', 'group', '组合'), big('ungroup', 'ungroup', '取消组合')] }
    ] },
    { id: 'review', label: '审阅', groups: [
      { label: '校对', items: [big('spell', 'spell', '拼写检查'), big('word-count', 'wordcount', '字数统计')] },
      { label: '批注', items: [big('comment', 'comment', '新建批注')] },
      { label: '更改', items: [big('protect', 'track', '保护工作表')] }
    ] },
    { id: 'view', label: '视图', groups: [
      { label: '工作簿视图', items: [big('view-normal', 'pageview', '普通'), big('view-page-layout', 'layout', '页面布局'), big('view-page-break', 'split', '分页预览')] },
      { label: '显示', items: [big('gridlines', 'grid', '网格线'), big('headings', 'headerrow', '标题')] },
      { label: '缩放', items: [big('zoom-reset', 'onepage', '100%'), big('zoom-page-width', 'fitpage', '页宽')] },
      { label: '窗口', items: [big('freeze', 'freeze', '冻结窗格'), big('new-window', 'new', '新建窗口')] }
    ] },
    { id: 'help', label: '帮助', groups: [
      { label: '帮助', items: [big('help', 'help', '帮助'), big('whats-new', 'lightbulb', '新增功能')] },
      { label: '反馈', items: [big('feedback', 'feedback', '反馈')] }
    ] }
  ];
}

export const EXCEL_APP = { kind: KIND, label: APP_LABEL, templates: TEMPLATES, createPayload, App: ExcelApp, color: '#217346', letter: 'X', importCsv };
