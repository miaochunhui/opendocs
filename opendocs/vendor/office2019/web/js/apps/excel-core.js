/* Excel 2019 网页版 · 纯逻辑核心（公式引擎 / 单元格模型 / 格式化），可在 Node 中单测 */
export const COLS = 26;
export const ROWS = 100;
export const DEFAULT_COL_WIDTH = 88;
export const DEFAULT_ROW_HEIGHT = 21;
export const SERIES_COLORS = ['#217346', '#2e75b6', '#c55a11', '#7030a0', '#bf9000', '#0f6cbd'];

export function colName(index) {
  let n = index + 1, s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
export function colIndex(name) {
  let n = 0;
  for (const ch of String(name).toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
export function keyOf(r, c) { return colName(c) + (r + 1); }
export function parseRef(ref) {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(String(ref || '').trim());
  if (!m) return null;
  const c = colIndex(m[1]), r = Number(m[2]) - 1;
  if (r < 0 || c < 0 || c >= 18278) return null;
  return { r, c };
}
export function parseRange(text) {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d+):\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(String(text || '').trim());
  if (!m) return null;
  const a = parseRef(m[1] + m[2]), b = parseRef(m[3] + m[4]);
  if (!a || !b) return null;
  return { r1: Math.min(a.r, b.r), c1: Math.min(a.c, b.c), r2: Math.max(a.r, b.r), c2: Math.max(a.c, b.c) };
}
export function normalizeRange(sel) {
  if (!sel) return { r1: 0, c1: 0, r2: 0, c2: 0 };
  return { r1: Math.min(sel.r1, sel.r2), c1: Math.min(sel.c1, sel.c2), r2: Math.max(sel.r1, sel.r2), c2: Math.max(sel.c1, sel.c2) };
}
export function rangeText(sel) {
  const n = normalizeRange(sel);
  return n.r1 === n.r2 && n.c1 === n.c2 ? keyOf(n.r1, n.c1) : keyOf(n.r1, n.c1) + ':' + keyOf(n.r2, n.c2);
}
export function createSheet(name = 'Sheet1', color = '#217346') {
  return { name, color, cells: {}, colWidths: {}, rowHeights: {}, charts: [], freeze: false, showGrid: true };
}
export function getCell(sheet, r, c) { return sheet.cells[keyOf(r, c)] || null; }
export function setCell(sheet, r, c, patch) {
  const k = keyOf(r, c);
  const cur = sheet.cells[k] || {};
  const next = { ...cur, ...patch };
  if (patch && 'v' in patch && !('f' in patch)) delete next.f;
  if (patch && 'f' in patch && patch.f != null && patch.f !== '') delete next.v;
  if ((next.v == null || next.v === '') && (next.f == null || next.f === '') && !next.style) delete sheet.cells[k];
  else sheet.cells[k] = next;
  return sheet.cells[k];
}
export function clearCell(sheet, r, c) {
  const k = keyOf(r, c);
  const cur = sheet.cells[k];
  if (cur && cur.style) sheet.cells[k] = { style: cur.style };
  else delete sheet.cells[k];
}

/* ---------------- 公式引擎 ---------------- */
class XLError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function isErr(v) { return typeof v === 'string' && v.charAt(0) === '#'; }
function toNum(v) {
  if (isErr(v)) throw new XLError(v);
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v == null || v === '') return 0;
  if (typeof v === 'string') {
    const n = Number(v.replace(/,/g, '').trim());
    if (Number.isFinite(n)) return n;
    throw new XLError('#VALUE!');
  }
  throw new XLError('#VALUE!');
}
function flatten(values) {
  const out = [];
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else out.push(v);
  };
  walk(values);
  return out;
}
function numbers(values) {
  return flatten(values).filter(v => typeof v === 'number' && Number.isFinite(v));
}
function compare(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const sa = a == null ? '' : String(a), sb = b == null ? '' : String(b);
  return sa.localeCompare(sb, 'zh-CN', { numeric: true });
}
function criteriaMatcher(criteria) {
  if (typeof criteria === 'string') {
    const m = /^(>=|<=|<>|>|<|=)?(.*)$/.exec(criteria);
    const op = m[1] || '=';
    const raw = m[2];
    const num = Number(raw);
    const target = Number.isFinite(num) && raw.trim() !== '' ? num : raw;
    return (v) => {
      const cmp = (typeof target === 'number' && typeof v === 'number') ? v - target : String(v ?? '').localeCompare(String(target), 'zh-CN', { numeric: true });
      if (op === '=') return cmp === 0;
      if (op === '<>') return cmp !== 0;
      if (op === '>') return cmp > 0;
      if (op === '<') return cmp < 0;
      if (op === '>=') return cmp >= 0;
      if (op === '<=') return cmp <= 0;
      return false;
    };
  }
  return (v) => v === criteria;
}
function serialOf(date) {
  const epoch = Date.UTC(1899, 11, 30);
  return (date.getTime() - epoch) / 86400000;
}
function dateFromSerial(n) {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000);
}

class FormulaParser {
  constructor(text) { this.text = String(text || ''); this.i = 0; this.tokens = this.tokenize(); this.p = 0; }
  tokenize() {
    const s = this.text, out = [];
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '"') {
        let j = i + 1, str = '';
        while (j < s.length) {
          if (s[j] === '"') {
            if (s[j + 1] === '"') { str += '"'; j += 2; continue; }
            break;
          }
          str += s[j++];
        }
        if (j >= s.length) throw new XLError('#VALUE!');
        out.push({ t: 'str', v: str }); i = j + 1; continue;
      }
      const ref = /^\$?[A-Za-z]{1,3}\$?\d+/.exec(s.slice(i));
      if (ref) { out.push({ t: 'ref', v: ref[0] }); i += ref[0].length; continue; }
      const num = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(s.slice(i));
      if (num) { out.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
      const ident = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(s.slice(i));
      if (ident) { out.push({ t: 'ident', v: ident[0].toUpperCase() }); i += ident[0].length; continue; }
      const op = /^(<=|>=|<>|[+\-*/^&%=<>(),:])/.exec(s.slice(i));
      if (op) { out.push({ t: op[0] }); i += op[0].length; continue; }
      throw new XLError('#VALUE!');
    }
    out.push({ t: 'eof' });
    return out;
  }
  peek() { return this.tokens[this.p]; }
  next() { return this.tokens[this.p++]; }
  expect(t) { if (this.peek().t !== t) throw new XLError('#VALUE!'); return this.next(); }
  parse() { const node = this.parseExpr(); if (this.peek().t !== 'eof') throw new XLError('#VALUE!'); return node; }
  parseExpr() { return this.parseComparison(); }
  parseComparison() {
    let left = this.parseConcat();
    const ops = ['=', '<>', '<', '>', '<=', '>='];
    while (ops.includes(this.peek().t)) { const op = this.next().t; left = { t: 'bin', op, l: left, r: this.parseConcat() }; }
    return left;
  }
  parseConcat() {
    let left = this.parseAdd();
    while (this.peek().t === '&') { this.next(); left = { t: 'bin', op: '&', l: left, r: this.parseAdd() }; }
    return left;
  }
  parseAdd() {
    let left = this.parseMul();
    while (this.peek().t === '+' || this.peek().t === '-') { const op = this.next().t; left = { t: 'bin', op, l: left, r: this.parseMul() }; }
    return left;
  }
  parseMul() {
    let left = this.parsePow();
    while (this.peek().t === '*' || this.peek().t === '/') { const op = this.next().t; left = { t: 'bin', op, l: left, r: this.parsePow() }; }
    return left;
  }
  parsePow() {
    let left = this.parseUnary();
    while (this.peek().t === '^') { this.next(); left = { t: 'bin', op: '^', l: left, r: this.parseUnary() }; }
    return left;
  }
  parseUnary() {
    if (this.peek().t === '-') { this.next(); return { t: 'un', op: '-', v: this.parseUnary() }; }
    if (this.peek().t === '+') { this.next(); return this.parseUnary(); }
    return this.parsePostfix();
  }
  parsePostfix() {
    let node = this.parsePrimary();
    while (this.peek().t === '%') { this.next(); node = { t: 'pct', v: node }; }
    return node;
  }
  parsePrimary() {
    const tok = this.peek();
    if (tok.t === 'num') { this.next(); return { t: 'num', v: tok.v }; }
    if (tok.t === 'str') { this.next(); return { t: 'str', v: tok.v }; }
    if (tok.t === 'ref') {
      this.next();
      if (this.peek().t === ':') {
        this.next();
        const b = this.next();
        if (b.t !== 'ref') throw new XLError('#VALUE!');
        return { t: 'range', a: tok.v, b: b.v };
      }
      return { t: 'ref', ref: tok.v };
    }
    if (tok.t === 'ident') {
      this.next();
      if (tok.v === 'TRUE') return { t: 'bool', v: true };
      if (tok.v === 'FALSE') return { t: 'bool', v: false };
      if (this.peek().t === '(') {
        this.next();
        const args = [];
        if (this.peek().t !== ')') {
          while (true) {
            args.push(this.parseExpr());
            if (this.peek().t === ',') { this.next(); continue; }
            break;
          }
        }
        this.expect(')');
        return { t: 'func', name: tok.v, args };
      }
      throw new XLError('#NAME?');
    }
    if (tok.t === '(') { this.next(); const node = this.parseExpr(); this.expect(')'); return node; }
    throw new XLError('#VALUE!');
  }
}

export function parseFormula(text) {
  return new FormulaParser(text).parse();
}

export function recalcSheet(sheet) {
  const cells = sheet.cells || {};
  const values = {};
  const errors = {};
  const stack = new Set();
  const cache = new Map();
  const keyCache = new Map();

  const get = (ref) => {
    const pos = parseRef(ref);
    if (!pos) throw new XLError('#REF!');
    const k = keyOf(pos.r, pos.c);
    if (cache.has(k)) return cache.get(k);
    const cell = cells[k];
    if (!cell) { cache.set(k, 0); values[k] = 0; return 0; }
    if (stack.has(k)) { cache.set(k, '#CIRC!'); return '#CIRC!'; }
    if (cell.f != null && String(cell.f).trim() !== '') {
      stack.add(k);
      try {
        let ast = keyCache.get(String(cell.f));
        if (!ast) { ast = parseFormula(cell.f); keyCache.set(String(cell.f), ast); }
        const v = evalNode(ast);
        if (isErr(v)) errors[k] = v;
        cache.set(k, v);
        values[k] = v;
        return v;
      } catch (err) {
        const code = err instanceof XLError ? err.code : '#VALUE!';
        errors[k] = code;
        cache.set(k, code);
        values[k] = code;
        return code;
      } finally { stack.delete(k); }
    }
    const v = coerceValue(cell.v);
    cache.set(k, v);
    values[k] = v;
    return v;
  };

  const getRange = (a, b) => {
    const pa = parseRef(a), pb = parseRef(b);
    if (!pa || !pb) throw new XLError('#REF!');
    const r1 = Math.min(pa.r, pb.r), r2 = Math.max(pa.r, pb.r);
    const c1 = Math.min(pa.c, pb.c), c2 = Math.max(pa.c, pb.c);
    const rows = [];
    for (let r = r1; r <= r2; r++) {
      const row = [];
      for (let c = c1; c <= c2; c++) row.push(get(keyOf(r, c)));
      rows.push(row);
    }
    return rows;
  };

  const evalNode = (node) => {
    switch (node.t) {
      case 'num': return node.v;
      case 'str': return node.v;
      case 'bool': return node.v;
      case 'ref': return get(node.ref);
      case 'range': return getRange(node.a, node.b);
      case 'pct': return toNum(evalNode(node.v)) / 100;
      case 'un': { const v = toNum(evalNode(node.v)); return node.op === '-' ? -v : v; }
      case 'bin': {
        const l = evalNode(node.l), r = evalNode(node.r);
        if (isErr(l)) throw new XLError(l);
        if (isErr(r)) throw new XLError(r);
        if (node.op === '&') return String(l ?? '') + String(r ?? '');
        if (['=', '<>', '<', '>', '<=', '>='].includes(node.op)) {
          const cmp = compare(l, r);
          if (node.op === '=') return cmp === 0;
          if (node.op === '<>') return cmp !== 0;
          if (node.op === '<') return cmp < 0;
          if (node.op === '>') return cmp > 0;
          if (node.op === '<=') return cmp <= 0;
          return cmp >= 0;
        }
        const a = toNum(l), b = toNum(r);
        if (node.op === '+') return a + b;
        if (node.op === '-') return a - b;
        if (node.op === '*') return a * b;
        if (node.op === '/') { if (b === 0) throw new XLError('#DIV/0!'); return a / b; }
        if (node.op === '^') return Math.pow(a, b);
        throw new XLError('#VALUE!');
      }
      case 'func': return callFunction(node.name, node.args, evalNode);
      default: throw new XLError('#VALUE!');
    }
  };

  for (const k of Object.keys(cells)) get(k);
  return { values, errors, cache };
}

function coerceValue(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const n = Number(v.replace(/,/g, '').trim());
    if (Number.isFinite(n) && v.trim() !== '') return n;
  }
  return v;
}

function callFunction(name, args, evalNode) {
  const ev = (i) => (args[i] ? evalNode(args[i]) : undefined);
  const evAll = () => args.map(evalNode);
  const firstErr = (vals) => { for (const v of vals) if (isErr(v)) throw new XLError(v); };
  switch (name) {
    case 'SUM': { const vals = evAll(); firstErr(flatten(vals)); return numbers(vals).reduce((a, b) => a + b, 0); }
    case 'PRODUCT': { const vals = evAll(); firstErr(flatten(vals)); return numbers(vals).reduce((a, b) => a * b, 1); }
    case 'AVERAGE': { const nums = numbers(evAll()); return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : '#DIV/0!'; }
    case 'COUNT': return numbers(evAll()).length;
    case 'COUNTA': return flatten(evAll()).filter(v => v !== '' && v != null).length;
    case 'MIN': { const nums = numbers(evAll()); return nums.length ? Math.min(...nums) : 0; }
    case 'MAX': { const nums = numbers(evAll()); return nums.length ? Math.max(...nums) : 0; }
    case 'ROUND': { const v = toNum(ev(0)), d = args.length > 1 ? toNum(ev(1)) : 0; const f = Math.pow(10, d); return Math.round(v * f) / f; }
    case 'ABS': return Math.abs(toNum(ev(0)));
    case 'SQRT': { const v = toNum(ev(0)); if (v < 0) throw new XLError('#NUM!'); return Math.sqrt(v); }
    case 'POWER': return Math.pow(toNum(ev(0)), toNum(ev(1)));
    case 'MOD': { const a = toNum(ev(0)), b = toNum(ev(1)); if (b === 0) throw new XLError('#DIV/0!'); return a % b; }
    case 'INT': return Math.floor(toNum(ev(0)));
    case 'LEN': return String(ev(0) ?? '').length;
    case 'LEFT': { const s = String(ev(0) ?? ''), n = args.length > 1 ? toNum(ev(1)) : 1; return s.slice(0, n); }
    case 'RIGHT': { const s = String(ev(0) ?? ''), n = args.length > 1 ? toNum(ev(1)) : 1; return s.slice(-n); }
    case 'MID': { const s = String(ev(0) ?? ''), start = toNum(ev(1)), n = toNum(ev(2)); return s.slice(start - 1, start - 1 + n); }
    case 'CONCAT': case 'CONCATENATE': return evAll().flat(Infinity).map(v => v == null ? '' : String(v)).join('');
    case 'UPPER': return String(ev(0) ?? '').toUpperCase();
    case 'LOWER': return String(ev(0) ?? '').toLowerCase();
    case 'TRIM': return String(ev(0) ?? '').trim();
    case 'IF': {
      const cond = ev(0);
      if (isErr(cond)) throw new XLError(cond);
      const truthy = typeof cond === 'string' ? cond.toUpperCase() === 'TRUE' : !!cond;
      return truthy ? (args[1] ? ev(1) : true) : (args[2] ? ev(2) : false);
    }
    case 'IFERROR': { try { const v = ev(0); return isErr(v) ? ev(1) : v; } catch (e) { return ev(1); } }
    case 'AND': return evAll().flat(Infinity).every(v => (typeof v === 'string' ? v.toUpperCase() === 'TRUE' : !!v));
    case 'OR': return evAll().flat(Infinity).some(v => (typeof v === 'string' ? v.toUpperCase() === 'TRUE' : !!v));
    case 'NOT': return !ev(0);
    case 'TODAY': return serialOf(new Date());
    case 'NOW': return serialOf(new Date());
    case 'VLOOKUP': {
      const needle = ev(0);
      const table = ev(1);
      const col = toNum(ev(2));
      const exact = args.length > 3 ? !ev(3) : true;
      if (!Array.isArray(table)) throw new XLError('#N/A');
      for (const row of table) {
        if (!Array.isArray(row)) continue;
        const cmp = compare(row[0], needle);
        if ((exact && cmp === 0) || (!exact && cmp <= 0)) {
          if (!exact) { /* 近似匹配：继续找更大的 */ }
          else return row[col - 1];
        }
      }
      if (!exact) {
        let best = null;
        for (const row of table) if (Array.isArray(row) && compare(row[0], needle) <= 0) best = row;
        if (best) return best[col - 1];
      }
      throw new XLError('#N/A');
    }
    case 'INDEX': {
      const table = ev(0), r = toNum(ev(1)), c = args.length > 2 ? toNum(ev(2)) : 0;
      if (!Array.isArray(table)) throw new XLError('#REF!');
      if (c > 0) return table[r - 1] ? table[r - 1][c - 1] : '#REF!';
      const row = table[r - 1];
      return Array.isArray(row) && row.length === 1 ? row[0] : row;
    }
    case 'MATCH': {
      const needle = ev(0), arr = flatten(ev(1));
      for (let i = 0; i < arr.length; i++) if (compare(arr[i], needle) === 0) return i + 1;
      throw new XLError('#N/A');
    }
    case 'COUNTIF': {
      const arr = flatten(ev(0)); const match = criteriaMatcher(ev(1));
      return arr.filter(match).length;
    }
    case 'SUMIF': {
      const arr = flatten(ev(0)); const match = criteriaMatcher(ev(1));
      const sums = args.length > 2 ? flatten(ev(2)) : arr;
      let total = 0;
      arr.forEach((v, i) => { if (match(v)) total += toNum(sums[i] ?? 0); });
      return total;
    }
    default: throw new XLError('#NAME?');
  }
}

export function formatValue(v, style = {}) {
  if (v == null || v === '') return '';
  if (isErr(v)) return v;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  const fmt = style.numFmt || 'general';
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (fmt === 'percent') return (v * 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '%';
    if (fmt === 'currency') return '¥' + v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (fmt === 'accounting') return '¥ ' + v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (fmt === 'number') return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (fmt === 'comma') return v.toLocaleString('zh-CN');
    if (fmt === 'date') { const d = dateFromSerial(v); return d.getUTCFullYear() + '/' + String(d.getUTCMonth() + 1).padStart(2, '0') + '/' + String(d.getUTCDate()).padStart(2, '0'); }
    if (fmt === 'decimal1') return v.toFixed(1);
    if (fmt === 'integer') return String(Math.round(v));
    if (Number.isInteger(v)) return String(v);
    return String(Number(v.toFixed(10)));
  }
  return String(v);
}

export function displayCell(sheet, r, c, values) {
  const k = keyOf(r, c);
  const cell = sheet.cells[k];
  if (!cell) return '';
  const v = values && k in values ? values[k] : coerceValue(cell.v);
  return formatValue(v, cell.style || {});
}

/* ---------------- 模板 ---------------- */
export function createPayload(template = 'blank') {
  if (template === 'dashboard') return dashboardPayload();
  if (template === 'budget') return budgetPayload();
  if (template === 'invoice') return invoicePayload();
  if (template === 'calendar') return calendarPayload();
  if (template === 'gradebook') return gradebookPayload();
  const sheet = createSheet('Sheet1');
  return { schema: 1, sheets: [sheet], active: 0, zoom: 100, showGrid: true, template };
}

function cell(v, style, f) {
  const out = {};
  if (f != null) out.f = f;
  else out.v = v;
  if (style) out.style = style;
  return out;
}
function add(sheet, ref, v, style, f) { sheet.cells[ref] = cell(v, style, f); }
function widths(sheet, map) { Object.assign(sheet.colWidths, map); }

function dashboardPayload() {
  const s = createSheet('销售仪表板');
  add(s, 'A1', '2026 年销售仪表板', { b: true, size: 18, color: '#185c37' });
  add(s, 'A2', '按季度汇总 · 数据为示例', { color: '#666666', size: 10 });
  const head = { b: true, color: '#ffffff', bg: '#217346', align: 'center' };
  ['A4', 'B4', 'C4', 'D4', 'E4'].forEach((ref, i) => add(s, ref, ['月份', '北区', '南区', '东区', '合计'][i], head));
  const months = ['一月', '二月', '三月', '四月', '五月', '六月'];
  const north = [128000, 142000, 135000, 158000, 171000, 189000];
  const south = [98000, 105000, 112000, 121000, 133000, 146000];
  const east = [76000, 82000, 79000, 91000, 97000, 108000];
  months.forEach((m, i) => {
    const r = i + 5;
    add(s, 'A' + r, m);
    add(s, 'B' + r, north[i], { numFmt: 'currency' });
    add(s, 'C' + r, south[i], { numFmt: 'currency' });
    add(s, 'D' + r, east[i], { numFmt: 'currency' });
    add(s, 'E' + r, null, { numFmt: 'currency', b: true }, 'SUM(B' + r + ':D' + r + ')');
  });
  add(s, 'A12', '总计', { b: true });
  ['B', 'C', 'D', 'E'].forEach(col => add(s, col + '12', null, { b: true, numFmt: 'currency', bg: '#e6f2ea' }, 'SUM(' + col + '5:' + col + '10)'));
  add(s, 'A14', '平均值', { b: true });
  ['B', 'C', 'D', 'E'].forEach(col => add(s, col + '14', null, { numFmt: 'currency' }, 'AVERAGE(' + col + '5:' + col + '10)'));
  add(s, 'A16', '目标', { b: true }); add(s, 'B16', 1500000, { numFmt: 'currency' });
  add(s, 'A17', '完成率', { b: true }); add(s, 'B17', null, { numFmt: 'percent', b: true, color: '#217346' }, 'E12/B16');
  add(s, 'A19', '最高月份', { b: true }); add(s, 'B19', null, {}, 'INDEX(A5:A10,MATCH(MAX(E5:E10),E5:E10,0))');
  add(s, 'A20', '最高销售额', { b: true }); add(s, 'B20', null, { numFmt: 'currency' }, 'MAX(E5:E10)');
  widths(s, { A: 92, B: 100, C: 100, D: 100, E: 110 });
  s.charts = [{ id: 'chart-1', type: 'column', range: 'A4:D10', x: 470, y: 58, w: 440, h: 268, title: '月度销售趋势' }];
  return { schema: 1, sheets: [s], active: 0, zoom: 100, showGrid: true, template: 'dashboard' };
}

function budgetPayload() {
  const s = createSheet('预算');
  add(s, 'A1', '2026 年度预算', { b: true, size: 18, color: '#185c37' });
  ['A3', 'B3', 'C3', 'D3'].forEach((ref, i) => add(s, ref, ['科目', '预算', '实际', '差异'][i], { b: true, color: '#fff', bg: '#217346' }));
  const rows = [['人力', 820000, 790000], ['软件', 160000, 172000], ['硬件', 240000, 228000], ['差旅', 90000, 76000], ['培训', 60000, 52000], ['其他', 50000, 61000]];
  rows.forEach((row, i) => {
    const r = i + 4;
    add(s, 'A' + r, row[0]); add(s, 'B' + r, row[1], { numFmt: 'currency' }); add(s, 'C' + r, row[2], { numFmt: 'currency' });
    add(s, 'D' + r, null, { numFmt: 'currency' }, 'C' + r + '-B' + r);
  });
  add(s, 'A10', '合计', { b: true });
  ['B', 'C', 'D'].forEach(col => add(s, col + '10', null, { b: true, numFmt: 'currency', bg: '#e6f2ea' }, 'SUM(' + col + '4:' + col + '9)'));
  widths(s, { A: 120, B: 110, C: 110, D: 110 });
  return { schema: 1, sheets: [s], active: 0, zoom: 100, showGrid: true, template: 'budget' };
}

function invoicePayload() {
  const s = createSheet('发票');
  add(s, 'A1', '发票', { b: true, size: 20, color: '#185c37' });
  add(s, 'A2', '发票号码：INV-2026-1017', { color: '#666' });
  ['A4', 'B4', 'C4', 'D4', 'E4'].forEach((ref, i) => add(s, ref, ['项目', '数量', '单价', '金额', '备注'][i], { b: true, color: '#fff', bg: '#217346' }));
  const rows = [['Office 2019 网页版', 1, 1200], ['部署与培训', 1, 800], ['维护服务', 12, 120]];
  rows.forEach((row, i) => {
    const r = i + 5;
    add(s, 'A' + r, row[0]); add(s, 'B' + r, row[1]); add(s, 'C' + r, row[2], { numFmt: 'currency' });
    add(s, 'D' + r, null, { numFmt: 'currency' }, 'B' + r + '*C' + r);
  });
  add(s, 'A9', '合计', { b: true }); add(s, 'D9', null, { b: true, numFmt: 'currency', bg: '#e6f2ea' }, 'SUM(D5:D7)');
  add(s, 'A10', '税额（6%）', { b: true }); add(s, 'D10', null, { numFmt: 'currency' }, 'D9*0.06');
  add(s, 'A11', '应付总额', { b: true }); add(s, 'D11', null, { b: true, numFmt: 'currency', color: '#217346' }, 'D9+D10');
  widths(s, { A: 180, B: 80, C: 100, D: 110, E: 150 });
  return { schema: 1, sheets: [s], active: 0, zoom: 100, showGrid: true, template: 'invoice' };
}

function calendarPayload() {
  const s = createSheet('日历');
  add(s, 'A1', '2026 年 10 月', { b: true, size: 18, color: '#185c37' });
  const days = ['一', '二', '三', '四', '五', '六', '日'];
  days.forEach((d, i) => add(s, keyOf(3, i), d, { b: true, color: '#fff', bg: '#217346', align: 'center' }));
  let day = 1;
  for (let week = 0; week < 5; week++) for (let c = 0; c < 7; c++) {
    const ref = keyOf(4 + week, c);
    if (day <= 31) add(s, ref, day, { align: 'center' });
    day++;
  }
  widths(s, { A: 70, B: 70, C: 70, D: 70, E: 70, F: 70, G: 70 });
  return { schema: 1, sheets: [s], active: 0, zoom: 100, showGrid: true, template: 'calendar' };
}

function gradebookPayload() {
  const s = createSheet('成绩单');
  add(s, 'A1', '班级成绩单', { b: true, size: 18, color: '#185c37' });
  const head = ['姓名', '语文', '数学', '英语', '总分', '平均分', '等级'];
  head.forEach((h, i) => add(s, keyOf(3, i), h, { b: true, color: '#fff', bg: '#217346', align: 'center' }));
  const students = [['张明', 88, 92, 85], ['李华', 76, 81, 90], ['王芳', 95, 89, 93], ['赵强', 62, 70, 66], ['陈静', 84, 78, 88]];
  students.forEach((row, i) => {
    const r = 4 + i;
    add(s, keyOf(r, 0), row[0]);
    add(s, keyOf(r, 1), row[1]); add(s, keyOf(r, 2), row[2]); add(s, keyOf(r, 3), row[3]);
    add(s, keyOf(r, 4), null, { b: true }, 'SUM(B' + r + ':D' + r + ')');
    add(s, keyOf(r, 5), null, { numFmt: 'decimal1' }, 'AVERAGE(B' + r + ':D' + r + ')');
    add(s, keyOf(r, 6), null, {}, 'IF(F' + r + '>=90,"A",IF(F' + r + '>=80,"B",IF(F' + r + '>=70,"C","D")))');
  });
  widths(s, { A: 100, B: 80, C: 80, D: 80, E: 90, F: 90, G: 80 });
  return { schema: 1, sheets: [s], active: 0, zoom: 100, showGrid: true, template: 'gradebook' };
}

export function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
export function sheetToCsv(sheet, values) {
  const used = usedRange(sheet);
  if (!used) return '';
  const lines = [];
  for (let r = used.r1; r <= used.r2; r++) {
    const row = [];
    for (let c = used.c1; c <= used.c2; c++) row.push(csvEscape(displayCell(sheet, r, c, values)));
    lines.push(row.join(','));
  }
  return lines.join('\n');
}
export function usedRange(sheet) {
  const keys = Object.keys(sheet.cells || {});
  if (!keys.length) return null;
  let r1 = Infinity, c1 = Infinity, r2 = -1, c2 = -1;
  for (const k of keys) { const p = parseRef(k); if (!p) continue; r1 = Math.min(r1, p.r); r2 = Math.max(r2, p.r); c1 = Math.min(c1, p.c); c2 = Math.max(c2, p.c); }
  return r2 >= 0 ? { r1, c1, r2, c2 } : null;
}
