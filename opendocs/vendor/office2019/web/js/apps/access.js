/* Office 2019 网页版 · Access（轻量数据库） */
import { h, qs, qsa, delegate, esc, debounce, fmtDate, download } from '../core/dom.js';
import { listDocuments, getDocument, createDocument, updateDocument, touchRecent, getRecent } from '../core/api.js';
import { Shell, big } from '../core/shell.js';
import { icon } from '../core/icons.js';

export const KIND = 'access';
export const APP_LABEL = 'Access';
function uid() { return 't-' + Math.random().toString(36).slice(2, 9); }
function col(name, type = 'text') { return { name, type }; }
function row(fields) { const r = {}; fields.forEach(f => r[f.name] = ''); return r; }

export const TEMPLATES = [
  { id: 'blank', name: '空白数据库', desc: '一张空表，从字段开始' },
  { id: 'contacts', name: '联系人', desc: '姓名、电话、邮箱、公司' },
  { id: 'inventory', name: '库存', desc: '物品、数量、单价、位置' },
];

function table(name, fields, rows = []) { return { id: uid(), name, fields, rows }; }
export function createPayload(template = 'blank') {
  if (template === 'contacts') {
    const f = [col('姓名'), col('电话'), col('邮箱'), col('公司')];
    return { schema: 1, tables: [table('联系人', f, [
      { 姓名: '张三', 电话: '13800000000', 邮箱: 'zhang@example.com', 公司: '示例公司' },
      { 姓名: '李四', 电话: '13900000000', 邮箱: 'li@example.com', 公司: '合作方' },
    ])], active: 0, template };
  }
  if (template === 'inventory') {
    const f = [col('物品'), col('数量', 'number'), col('单价', 'number'), col('位置')];
    return { schema: 1, tables: [table('库存', f, [
      { 物品: 'A4 纸', 数量: 24, 单价: 35, 位置: 'A-01' },
      { 物品: '签字笔', 数量: 120, 单价: 2.5, 位置: 'B-03' },
    ])], active: 0, template };
  }
  const f = [col('ID'), col('名称'), col('备注')];
  return { schema: 1, tables: [table('表1', f, [row(f)])], active: 0, template };
}

function normalizePayload(p) {
  if (!p || !Array.isArray(p.tables) || !p.tables.length) return createPayload('blank');
  p.tables.forEach(t => {
    if (!t.id) t.id = uid();
    if (!Array.isArray(t.fields) || !t.fields.length) t.fields = [col('ID'), col('名称')];
    if (!Array.isArray(t.rows)) t.rows = [];
  });
  if (typeof p.active !== 'number' || p.active < 0 || p.active >= p.tables.length) p.active = 0;
  return p;
}

function buildTabs() {
  return [
    { id: 'home', label: '开始', groups: [
      { label: '视图', items: [big('datasheet', 'table', '数据表'), big('design', 'settings', '设计视图')] },
      { label: '记录', items: [big('add-row', 'new', '新建记录'), big('delete-row', 'trash', '删除记录'), big('save', 'save', '保存')] },
      { label: '排序和筛选', items: [big('query', 'filter', '查询'), big('clear-query', 'clear', '清除筛选')] },
      { label: '导出', items: [big('export-csv', 'export', 'CSV'), big('export-html', 'export', 'HTML'), big('print', 'print', '打印')] },
    ] },
    { id: 'create', label: '创建', groups: [
      { label: '表', items: [big('new-table', 'table', '新建表'), big('add-field', 'columns', '新建字段')] },
      { label: '查询', items: [big('query', 'filter', '查询设计')] },
      { label: '报表', items: [big('report', 'report', '报表')] },
    ] },
    { id: 'data', label: '数据', groups: [
      { label: '记录', items: [big('add-row', 'new', '新建记录'), big('delete-row', 'trash', '删除记录')] },
      { label: '导出', items: [big('export-csv', 'export', 'CSV'), big('export-html', 'export', 'HTML')] },
    ] },
    { id: 'view', label: '视图', groups: [
      { label: '显示', items: [big('datasheet', 'table', '数据表'), big('design', 'settings', '设计视图')] },
    ] },
  ];
}

export class AccessApp {
  constructor({ doc }) {
    this.doc = doc;
    this.payload = normalizePayload(doc.payload);
    this.tableIndex = this.payload.active || 0;
    this.query = null;
    this._save = debounce(() => this.save(true), 700);
  }
  get table() { return this.payload.tables[this.tableIndex]; }
  get visibleRows() { return this.query ? this.table.rows.filter(r => this.match(r)) : this.table.rows; }
  match(r) {
    if (!this.query) return true;
    const v = String(r[this.query.field] ?? '').toLowerCase();
    const q = String(this.query.value ?? '').toLowerCase();
    if (this.query.op === 'contains') return v.includes(q);
    if (this.query.op === 'equals') return v === q;
    if (this.query.op === 'not-empty') return v.trim() !== '';
    return true;
  }

  mount(root) {
    this.shell = new Shell({ kind: KIND, appLabel: APP_LABEL, docName: this.doc.name, tabs: buildTabs(), activeTab: 'home',
      onCommand: (cmd, arg, el) => this.exec(cmd, arg, el), onSave: () => this.save(false), onClose: () => this.close(),
      app: this, statusLeft: '<span class="st-item">Access</span><span class="st-sep"></span><span class="st-item">数据表视图</span>' });
    const ws = this.shell.mount(root); this.ws = ws;
    ws.innerHTML = '<aside class="acc-left"><div class="acc-left-head"><span>表</span><button class="icon-btn" id="acc-new-table" title="新建表" aria-label="新建表">' + icon('new', 14) + '</button></div><div id="acc-tables" class="acc-tables"></div></aside>' +
      '<section class="acc-main"><div class="acc-head"><div><h2 id="acc-title"></h2><div class="sub" id="acc-sub"></div></div><div style="margin-left:auto;display:flex;gap:6px"><button class="btn btn-sm" data-cmd="add-row">新建记录</button><button class="btn btn-sm" data-cmd="query">筛选</button></div></div><div class="acc-grid-wrap" id="acc-grid"></div></section>' +
      '<aside class="acc-right" id="acc-right" aria-label="表结构"></aside>';
    qs('#acc-new-table', ws).onclick = () => this.newTable();
    this.ws.addEventListener('input', (ev) => {
      const td = ev.target.closest('[data-row][data-field]');
      if (!td) return;
      const r = Number(td.dataset.row), f = td.dataset.field;
      this.table.rows[r][f] = td.innerText;
      this._save();
    });
    this.ws.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-del-row]'); if (b) { this.table.rows.splice(Number(b.dataset.delRow), 1); this.renderAll(); this._save(); }
    });
    this.renderAll();
  }

  renderAll() { this.renderTables(); this.renderGrid(); this.renderRight(); this.shell.setDocName(this.doc.name); }
  renderTables() {
    const wrap = qs('#acc-tables', this.ws); if (!wrap) return;
    wrap.innerHTML = this.payload.tables.map((t, i) => '<button class="acc-table' + (i === this.tableIndex ? ' on' : '') + '" data-table="' + i + '"><span class="ico">' + icon('table', 14) + '</span><span>' + esc(t.name) + '</span><span class="cnt">' + t.rows.length + '</span></button>').join('');
    wrap.querySelectorAll('[data-table]').forEach(b => b.onclick = () => { this.tableIndex = Number(b.dataset.table); this.query = null; this.renderAll(); this._save(); });
  }
  renderGrid() {
    const t = this.table;
    qs('#acc-title', this.ws).textContent = t.name;
    qs('#acc-sub', this.ws).textContent = t.fields.length + ' 个字段 · ' + this.visibleRows.length + ' 条记录' + (this.query ? ' · 已筛选' : '');
    const rows = this.visibleRows;
    let html = '<table class="acc-grid"><thead><tr>' + t.fields.map(f => '<th>' + esc(f.name) + '<small>' + esc(f.type) + '</small></th>').join('') + '<th class="acc-del-col"><span class="sr-only">操作</span></th></tr></thead><tbody>';
    if (!rows.length) html += '<tr><td colspan="' + (t.fields.length + 1) + '" class="muted" style="padding:24px;text-align:center">没有记录；点击「新建记录」。</td></tr>';
    rows.forEach((r) => {
      const ri = t.rows.indexOf(r);
      html += '<tr>' + t.fields.map(f => '<td contenteditable="true" data-row="' + ri + '" data-field="' + esc(f.name) + '">' + esc(r[f.name] ?? '') + '</td>').join('') + '<td class="acc-del-col"><button class="icon-btn" data-del-row="' + ri + '" title="删除记录" aria-label="删除记录">' + icon('trash', 12) + '</button></td></tr>';
    });
    html += '</tbody></table>';
    qs('#acc-grid', this.ws).innerHTML = html;
  }
  renderRight() {
    const pane = qs('#acc-right', this.ws); if (!pane) return;
    const t = this.table;
    pane.innerHTML = '<div class="acc-pane-title">表结构</div><div class="acc-pane-sec">' + t.fields.map((f, i) => '<div class="row"><span>' + esc(f.name) + '</span><small>' + esc(f.type) + '</small></div>').join('') + '</div>' +
      '<div class="acc-pane-title" style="margin-top:14px">记录</div><div class="acc-pane-sec"><div class="row"><span>总数</span><span>' + t.rows.length + '</span></div><div class="row"><span>当前视图</span><span>' + this.visibleRows.length + '</span></div></div>' +
      '<div class="acc-pane-title" style="margin-top:14px">操作</div><div class="acc-pane-sec"><button class="btn btn-sm" id="acc-add-field">新建字段</button> <button class="btn btn-sm" id="acc-export">导出 CSV</button></div>';
    qs('#acc-add-field', pane).onclick = () => this.addField();
    qs('#acc-export', pane).onclick = () => this.exportCsv();
  }
  addRow() { const r = {}; this.table.fields.forEach(f => r[f.name] = ''); this.table.rows.push(r); this.query = null; this.renderAll(); this._save(); }
  newTable() { const name = prompt('表名称', '表' + (this.payload.tables.length + 1)); if (!name) return; this.payload.tables.push({ id: uid(), name, fields: [col('ID'), col('名称'), col('备注')], rows: [] }); this.tableIndex = this.payload.tables.length - 1; this.query = null; this.renderAll(); this._save(); }
  addField() { const name = prompt('字段名称', '新字段'); if (!name) return; const type = confirm('这是数字字段吗？确定=数字，取消=文本') ? 'number' : 'text'; this.table.fields.push(col(name, type)); this.table.rows.forEach(r => { if (!(name in r)) r[name] = ''; }); this.renderAll(); this._save(); }
  queryDialog() {
    const fields = this.table.fields.map(f => f.name);
    this.shell.dialog({ title: '筛选记录', wide: false,
      body: '<div class="field"><label>字段</label><div class="grow"><select class="office-input" id="acc-q-field">' + fields.map(f => '<option>' + esc(f) + '</option>').join('') + '</select></div></div>' +
        '<div class="field"><label>条件</label><div class="grow"><select class="office-input" id="acc-q-op"><option value="contains">包含</option><option value="equals">等于</option><option value="not-empty">非空</option></select><input class="office-input" id="acc-q-value" placeholder="值" style="width:120px"></div></div>',
      footer: [{ label: '清除筛选', action: () => { this.query = null; this.renderGrid(); return false; } }, { label: '取消' }, { label: '应用', primary: true, action: (d) => { this.query = { field: qs('#acc-q-field', d.el).value, op: qs('#acc-q-op', d.el).value, value: qs('#acc-q-value', d.el).value }; this.renderGrid(); this.renderRight(); } }] });
  }
  exportCsv() { const t = this.table; const escv = v => '"' + String(v ?? '').replace(/"/g, '""') + '"'; const csv = [t.fields.map(f => escv(f.name)).join(',')].concat(t.rows.map(r => t.fields.map(f => escv(r[f.name])).join(','))).join('\r\n'); download(t.name + '.csv', '\ufeff' + csv, 'text/csv;charset=utf-8'); }
  exportHtml() { const t = this.table; let html = '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(t.name) + '</title><style>body{font-family:Calibri,"Noto Sans SC",sans-serif;padding:24px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #c8c6c4;padding:6px 8px;text-align:left}th{background:#e6f4f1}</style></head><body><h1>' + esc(t.name) + '</h1><table><thead><tr>' + t.fields.map(f => '<th>' + esc(f.name) + '</th>').join('') + '</tr></thead><tbody>' + t.rows.map(r => '<tr>' + t.fields.map(f => '<td>' + esc(r[f.name] ?? '') + '</td>').join('') + '</tr>').join('') + '</tbody></table></body></html>'; download(t.name + '.html', html, 'text/html;charset=utf-8'); }
  report() { this.shell.dialog({ title: '报表预览', wide: true, body: this.printPreview(), footer: [{ label: '关闭' }, { label: '打印', primary: true, action: () => { this.shell.closeTopDialog(); setTimeout(() => window.print(), 100); } }] }); }
  printPreview() { const t = this.table; return '<h2>' + esc(t.name) + '</h2><p class="muted">' + t.rows.length + ' 条记录 · ' + fmtDate(this.doc.updated_at) + '</p><table><thead><tr>' + t.fields.map(f => '<th>' + esc(f.name) + '</th>').join('') + '</tr></thead><tbody>' + t.rows.map(r => '<tr>' + t.fields.map(f => '<td>' + esc(r[f.name] ?? '') + '</td>').join('') + '</tr>').join('') + '</tbody></table>'; }
  print() { this.shell.closeTopDialog(); setTimeout(() => window.print(), 100); }

  exec(cmd) {
    switch (cmd) {
      case 'save': return this.save(false);
      case 'add-row': return this.addRow();
      case 'delete-row': this.shell.toast('点击行尾的删除按钮'); return;
      case 'new-table': return this.newTable();
      case 'add-field': return this.addField();
      case 'query': return this.queryDialog();
      case 'clear-query': this.query = null; this.renderGrid(); this.renderRight(); return;
      case 'export-csv': return this.exportCsv();
      case 'export-html': return this.exportHtml();
      case 'print': case 'report': return this.report();
      case 'datasheet': return this.shell.toast('数据表视图');
      case 'design': return this.shell.dialog({ title: '设计视图', wide: true, body: '<p>字段：' + this.table.fields.map(f => esc(f.name) + ' (' + esc(f.type) + ')').join('、') + '</p><p class="muted">轻量版只支持文本/数字字段；关系、索引、窗体和宏未实现。</p>', footer: [{ label: '关闭' }] });
      default: return this.shell.toast('「' + cmd + '」未实现');
    }
  }
  async save(silent = false) { this.payload.active = this.tableIndex; this.shell.setSaveState('saving'); try { const res = await updateDocument(this.doc.id, { name: this.doc.name, payload: this.payload }); this.doc = res.document || this.doc; this.shell.setSaveState('saved'); if (!silent) this.shell.toast('已保存'); return true; } catch (err) { this.shell.setSaveState('error', '保存失败：' + err.message); if (!silent) this.shell.toast('保存失败：' + err.message, 'error'); return false; } }
  async newFromTemplate(id) { const tpl = TEMPLATES.find(t => t.id === id) || TEMPLATES[0]; try { const res = await createDocument(KIND, tpl.id === 'blank' ? '数据库1' : tpl.name, createPayload(tpl.id)); touchRecent(res.document); location.hash = '#/access/' + res.document.id; } catch (err) { this.shell.toast('新建失败：' + err.message, 'error'); } }
  async openDoc(id) { if (!id) { this.shell.toast('打开：从 Office 中心选择数据库'); return; } try { const res = await getDocument(id); touchRecent(res.document); location.hash = '#/access/' + res.document.id; } catch (_) {} }
  async loadRecent() { try { const res = await listDocuments(KIND); this.recentDocs = (res.documents || []).filter(d => d.id !== this.doc.id); } catch (_) { this.recentDocs = []; } }
  async saveAs() { const name = await this.shell.prompt('数据库名称', this.doc.name, '另存为'); if (!name) return; try { const res = await createDocument(KIND, name, this.payload); this.doc = res.document; touchRecent(this.doc); this.shell.setDocName(this.doc.name); location.hash = '#/access/' + this.doc.id; } catch (err) { this.shell.toast('另存为失败：' + err.message, 'error'); } }
  async close() { const ok = await this.save(true); if (ok) location.hash = '#/'; }
  info() { return [['数据库', esc(this.doc.name)], ['表', String(this.payload.tables.length)], ['记录', String(this.table.rows.length)], ['修改时间', fmtDate(this.doc.updated_at)], ['格式', 'Office 2019 Access 网页格式（JSON）']]; }
  exports() { return [{ id: 'csv', name: 'CSV (.csv)', desc: '当前表' }, { id: 'html', name: '网页 (.html)', desc: '当前表' }, { id: 'pdf', name: 'PDF（打印）', desc: '浏览器打印' }]; }
  exportAs(id) { if (id === 'csv') return this.exportCsv(); if (id === 'html') return this.exportHtml(); if (id === 'pdf') return this.report(); }
  share() { navigator.clipboard.writeText(location.href).then(() => this.shell.toast('链接已复制')).catch(() => this.shell.toast('浏览器拒绝访问剪贴板', 'warn')); }
  setTheme() {} getTheme() { return 'office'; } setOption() {} clearLocal() {}
  destroy() { if (this.shell) this.shell.destroy(); }
}

export const ACCESS_APP = { kind: KIND, label: APP_LABEL, templates: TEMPLATES, createPayload, App: AccessApp, color: '#a4373a', letter: 'A' };
