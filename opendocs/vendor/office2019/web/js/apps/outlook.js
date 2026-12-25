/* Outlook 2019 网页版 */
import { h, qs, qsa, on, delegate, esc, debounce, fmtDate, timeAgo, download, clamp, pickFile } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { Shell, big, small, col, combo, color } from '../core/shell.js';
import { api, listDocuments, getDocument, createDocument, updateDocument, touchRecent } from '../core/api.js';

export const KIND = 'outlook';
export const APP_LABEL = 'Outlook';
const FOLDERS = [
  { id: 'inbox', name: '收件箱', icon: 'inbox' },
  { id: 'sent', name: '已发送', icon: 'sent' },
  { id: 'drafts', name: '草稿', icon: 'drafts' },
  { id: 'deleted', name: '已删除', icon: 'deleted' },
  { id: 'junk', name: '垃圾邮件', icon: 'junk' },
  { id: 'archive', name: '存档', icon: 'archive' },
];
export const TEMPLATES = [
  { id: 'blank', name: '空白邮箱', desc: '从空收件箱开始' },
  { id: 'inbox', name: '收件箱示例', desc: '五封欢迎邮件' },
  { id: 'calendar', name: '日历示例', desc: '邮件与本月日程' },
];
function mid() { return 'm-' + Math.random().toString(36).slice(2, 10); }
function msg(from, email, subject, preview, body, extra = {}) {
  return { id: mid(), folder: 'inbox', from, email, to: '本地用户 <me@example.com>', subject, preview, body, date: new Date().toISOString(), read: false, flagged: false, hasAttachment: false, ...extra };
}
export function createPayload(template = 'blank') {
  if (template === 'inbox') return inboxPayload();
  if (template === 'calendar') return calendarPayload();
  return { schema: 1, messages: [], folder: 'inbox', active: null, view: 'mail', calendar: [], template };
}
function inboxPayload() {
  return {
    schema: 1, folder: 'inbox', active: null, view: 'mail', template: 'inbox',
    messages: [
      msg('Office 团队', 'office@example.com', '欢迎使用 Office 2019 网页版', 'Word、Excel、PowerPoint、OneNote 和 Outlook 都在浏览器里。', '<p>你好，</p><p>欢迎使用 Office 2019 网页版。你可以从左侧的文件夹切换邮件，也可以从 Office 中心打开其它应用。</p><p>这个邮箱是本地示例：所有邮件都保存在本机服务端，不会发往 Microsoft 或任何第三方。</p><p>— Office 团队</p>', { read: false }),
      msg('产品更新', 'updates@example.com', '本周更新：图表与导入导出', 'Excel 新增柱形图/折线图/饼图，Word 支持 .doc 导出。', '<p>本周更新：</p><ul><li>Excel 新增柱形图、折线图、饼图。</li><li>Word 支持导出 Word 可打开的 .doc（HTML 格式）。</li><li>OneNote 与 Outlook 完成首版。</li></ul><p>欢迎试用并反馈。</p>'),
      msg('会议邀请', 'calendar@example.com', '邀请：Office 2019 上线评审', '10 月 17 日 16:00 · 线上会议', '<p>邀请你参加 Office 2019 网页版上线评审。</p><p><b>时间：</b>2026 年 10 月 17 日 16:00<br><b>地点：</b>线上会议<br><b>议程：</b>功能演示、公网验收、文档页。</p>', { flagged: true }),
      msg('人力资源', 'hr@example.com', '十月考勤提醒', '请在 10 月 25 日前确认本月考勤。', '<p>各位同事：</p><p>请在 10 月 25 日前登录系统确认本月考勤。如有异常，请联系人力资源。</p>'),
      msg('安全提示', 'security@example.com', '不要在不信任的页面输入密码', '这是一封安全提醒示例。', '<p>这是一封安全提醒示例：不要在不可信的页面输入账号密码；本应用没有 Microsoft 账户登录。</p>', { read: true }),
    ],
  };
}
function calendarPayload() {
  const p = inboxPayload(); p.template = 'calendar'; p.view = 'calendar';
  p.calendar = [
    { id: 'e1', date: '2026-10-17', time: '16:00', title: 'Office 2019 上线评审' },
    { id: 'e2', date: '2026-10-21', time: '10:30', title: '产品周会' },
    { id: 'e3', date: '2026-10-27', time: '14:00', title: '文档页复审' },
  ];
  return p;
}

export class OutlookApp {
  constructor({ doc, config }) {
    this.doc = doc;
    this.config = config || {};
    this.payload = normalizePayload(doc.payload);
    this.account = this.payload.account || (this.payload.accounts[0] && this.payload.accounts[0].id) || 'local';
    this.folder = this.payload.folder || 'inbox';
    this.activeId = this.payload.active || null;
    this.view = this.payload.view || 'mail';
    this.filter = '';
    this.theme = localStorage.getItem('office2019.theme') || 'colorful';
    this.recentDocs = [];
    this._save = debounce(() => this.save(true), 700);
  }
  get accounts() { return this.payload.accounts || []; }
  get messages() { return (this.payload.messages || []).filter(m => !m.account || m.account === this.account); }
  get visible() { return this.messages.filter(m => m.folder === this.folder && (!this.filter || (m.subject + ' ' + m.from + ' ' + m.preview).toLowerCase().includes(this.filter))).sort((a, b) => String(b.date).localeCompare(String(a.date))); }
  get active() { return this.messages.find(m => m.id === this.activeId) || null; }

  mount(root) {
    this.tabs = buildTabs();
    this.shell = new Shell({ kind: KIND, appLabel: APP_LABEL, docName: this.doc.name, tabs: this.tabs, app: this,
      onSave: () => this.save(false), onClose: () => this.close(), onCommand: (c,a,e) => this.exec(c,a,e), onZoom: () => {}, statusLeft: '' });
    this.workspace = this.shell.mount(root);
    this.shell.applyTheme(this.theme);
    this.workspace.classList.add('outlook');
    this.workspace.innerHTML = '<aside class="ol-nav"><div class="ol-nav-head"><span>Outlook</span><select class="office-input" id="ol-account" aria-label="账户" style="max-width:104px;height:24px;font-size:10.5px"></select><button class="icon-btn" id="ol-settings" title="设置">' + icon('options', 15) + '</button></div>' +
      '<button class="ol-newmsg" id="ol-new">' + icon('new', 15) + ' 新建邮件</button><div class="ol-folders" id="ol-folders"></div>' +
      '<div style="padding:10px 14px;border-top:1px solid #edebe9"><button class="ol-folder" id="ol-view-calendar" style="width:100%"><span class="ico">' + icon('calendar', 16) + '</span>日历</button></div></aside>' +
      '<section class="ol-list"><div class="ol-list-head"><div><h2 id="ol-title">收件箱</h2><span class="sub" id="ol-sub"></span></div><div style="margin-left:auto;display:flex;gap:4px;align-items:center"><input class="office-input" id="ol-search" placeholder="搜索邮件" style="width:150px;height:26px"><button class="icon-btn" data-cmd="refresh" title="刷新">' + icon('refresh', 15) + '</button></div></div><div class="ol-list" id="ol-list"></div></section>' +
      '<section class="ol-reading" id="ol-reading"></section>';
    this.folderEl = qs('#ol-folders', this.workspace);
    this.listEl = qs('#ol-list', this.workspace);
    this.readingEl = qs('#ol-reading', this.workspace);
    this.titleEl = qs('#ol-title', this.workspace);
    this.subEl = qs('#ol-sub', this.workspace);
    qs('#ol-new', this.workspace).onclick = () => this.openCompose();
    qs('#ol-view-calendar', this.workspace).onclick = () => this.setView('calendar');
    qs('#ol-search', this.workspace).addEventListener('input', (ev) => { this.filter = ev.target.value.trim().toLowerCase(); this.renderList(); });
    qs('#ol-settings', this.workspace).onclick = () => this.shell.openBackstage('options');
    if (!this.activeId && this.visible.length) { this.activeId = this.visible[0].id; this.visible[0].read = true; }
    this.renderAccounts(); this.renderFolders(); this.renderList(); this.renderReading();
    this.shell.setStatusLeft('<span class="st-item">' + this.visible.length + ' 个项目</span><span class="st-sep"></span><span class="st-item">' + this.messages.filter(m => m.folder === 'inbox' && !m.read).length + ' 封未读</span>');
    touchRecent(this.doc); this.loadRecent();
    this.workspace.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'n') { ev.preventDefault(); this.openCompose(); }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); this.save(false); }
    });
  }
  destroy() { this._save.cancel(); if (this.shell) this.shell.destroy(); }

  renderAccounts() {
    const sel = qs('#ol-account', this.workspace);
    if (!sel) return;
    sel.innerHTML = this.accounts.map(a => '<option value="' + esc(a.id) + '" ' + (a.id === this.account ? 'selected' : '') + '>' + esc(a.name) + '</option>').join('') + '<option value="__new">+ 添加账户</option>';
    sel.onchange = async () => {
      if (sel.value === '__new') {
        const name = await this.shell.prompt('账户名称', '工作账户', '添加账户');
        if (!name) { sel.value = this.account; return; }
        const email = await this.shell.prompt('邮箱地址', 'user@example.com', '添加账户');
        if (!email) { sel.value = this.account; return; }
        const id = 'acct-' + Date.now().toString(36);
        this.accounts.push({ id, name, email });
        this.account = id;
        this.renderAccounts(); this.renderFolders(); this.renderList(); this.renderReading(); this._save();
        return;
      }
      this.account = sel.value; this.activeId = null; this.renderFolders(); this.renderList(); this.renderReading(); this._save();
    };
  }

  renderFolders() {
    this.folderEl.innerHTML = FOLDERS.map(f => {
      const count = f.id === 'inbox' ? this.messages.filter(m => m.folder === 'inbox' && !m.read).length : this.messages.filter(m => m.folder === f.id).length;
      return '<button class="ol-folder' + (f.id === this.folder && this.view === 'mail' ? ' on' : '') + '" data-folder="' + f.id + '"><span class="ico">' + icon(f.icon, 16) + '</span>' + f.name + (count ? '<span class="count">' + count + '</span>' : '') + '</button>';
    }).join('');
    this.folderEl.querySelectorAll('[data-folder]').forEach(b => b.onclick = () => { this.folder = b.dataset.folder; this.activeId = null; this.view = 'mail'; this.renderFolders(); this.renderList(); this.renderReading(); this._save(); });
  }

  renderList() {
    if (this.view === 'calendar') { this.renderCalendar(); return; }
    this.titleEl.textContent = (FOLDERS.find(f => f.id === this.folder) || {}).name || '邮件';
    this.subEl.textContent = this.filter ? '搜索：' + this.filter : '';
    if (!this.visible.length) {
      this.listEl.innerHTML = '<div class="empty-recent" style="padding:44px 20px"><div class="big">' + icon('email', 34) + '</div>此文件夹没有邮件。</div>';
      return;
    }
    this.listEl.innerHTML = this.visible.map(m => '<div class="mail-item' + (m.id === this.activeId ? ' on' : '') + (m.read ? '' : ' unread') + '" data-mail="' + m.id + '">' +
      (m.read ? '' : '<span class="unread-dot"></span>') +
      '<span class="m-avatar" style="background:' + avatarColor(m.from) + ';color:#fff">' + esc((m.from || '?').slice(0, 1)) + '</span>' +
      '<span style="min-width:0"><span class="from">' + esc(m.from) + (m.flagged ? ' ' + icon('flag', 11) : '') + '</span><span class="subj">' + esc(m.subject) + '</span><span class="preview">' + esc(m.preview || '') + '</span></span>' +
      '<span class="m-time">' + timeAgo(m.date) + '</span></div>').join('');
    this.listEl.querySelectorAll('[data-mail]').forEach(b => b.onclick = () => this.openMessage(b.dataset.mail));
    this.shell.setStatusLeft('<span class="st-item">' + this.visible.length + ' 个项目</span><span class="st-sep"></span><span class="st-item">' + this.messages.filter(m => m.folder === 'inbox' && !m.read).length + ' 封未读</span>');
  }

  openMessage(id) {
    const m = this.messages.find(x => x.id === id); if (!m) return;
    this.activeId = id; m.read = true; this.renderList(); this.renderReading(); this.renderFolders(); this._save();
  }

  renderReading() {
    if (this.view === 'calendar') { this.loading = false; return; }
    const m = this.active;
    if (!m) {
      this.readingEl.innerHTML = '<div style="flex:1;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;color:#8a8886"><div style="font-size:34px">' + icon('email', 34) + '</div><div>选择一封邮件阅读</div><div style="font-size:11px">或点击「新建邮件」开始撰写。</div></div>';
      return;
    }
    this.readingEl.innerHTML = '<div class="ol-reading-head"><h1>' + esc(m.subject) + '</h1><div class="ol-reading-meta"><span class="m-avatar" style="background:' + avatarColor(m.from) + ';color:#fff">' + esc((m.from || '?').slice(0, 1)) + '</span><span><b>' + esc(m.from) + '</b> &lt;' + esc(m.email) + '&gt;</span><span class="muted">·</span><span class="muted">' + fmtDate(m.date) + '</span></div></div>' +
      '<div class="ol-reading-body">' + (m.body || '<p>' + esc(m.preview || '') + '</p>') + this.attachmentsHtml(m) + '</div>' +
      '<div class="ol-reply"><input id="ol-quick-reply" placeholder="快速回复…"><button class="btn primary" id="ol-quick-send">发送</button><button class="btn" data-cmd="reply">' + icon('reply', 14) + ' 回复</button><button class="btn" data-cmd="forward">' + icon('forward', 14) + ' 转发</button></div>';
    const input = qs('#ol-quick-reply', this.readingEl);
    qs('#ol-quick-send', this.readingEl).onclick = () => { const text = input.value.trim(); if (!text) return; this.reply(m, text); };
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); qs('#ol-quick-send', this.readingEl).click(); } });
    this.readingEl.querySelectorAll('[data-cmd]').forEach(b => b.onclick = () => this.exec(b.dataset.cmd));
  }

  reply(m, text) {
    const acct = this.accounts.find(a => a.id === this.account) || { name: '本地用户', email: 'me@example.com' };
    this.payload.messages.push({ id: mid(), folder: 'sent', account: this.account, from: acct.name, email: acct.email, to: m.from + ' <' + m.email + '>', subject: 'Re: ' + m.subject, preview: text.slice(0, 90), body: '<p>' + esc(text) + '</p><hr><p class="sig">在 ' + fmtDate(m.date) + '，' + esc(m.from) + ' 写道：</p><blockquote>' + (m.body || '') + '</blockquote>', date: new Date().toISOString(), read: true, flagged: false, hasAttachment: false });
    this.shell.toast('回复已放入「已发送」'); this._save();
  }

  openCompose(mode = 'new', orig = null) {
    if (this.composeEl) return;
    this.composeAttachments = [];
    const to = mode === 'reply' && orig ? orig.email : mode === 'forward' && orig ? '' : '';
    const subject = mode === 'reply' && orig ? 'Re: ' + orig.subject : mode === 'forward' && orig ? 'Fwd: ' + orig.subject : '';
    const body = mode === 'forward' && orig ? '<p><br></p><p class="sig">---------- 转发邮件 ----------</p>' + (orig.body || '') : '';
    const el = h('div', { class: 'ol-compose' });
    el.innerHTML = '<div class="ol-compose-head">' + (mode === 'new' ? '新邮件' : mode === 'reply' ? '回复' : '转发') + '<button class="x" id="cmp-close">' + icon('close', 13) + '</button></div>' +
      '<div class="row"><label>收件人</label><input id="cmp-to" value="' + esc(to) + '" placeholder="姓名或邮箱"></div>' +
      '<div class="row"><label>主题</label><input id="cmp-subject" value="' + esc(subject) + '"></div>' +
      '<div class="row" id="cmp-attach-row" style="display:none"><label>附件</label><div id="cmp-attach-list" style="display:flex;gap:6px;flex-wrap:wrap"></div></div>' +
      '<textarea id="cmp-body" placeholder="撰写邮件…">' + esc(body.replace(/<[^>]+>/g, '')) + '</textarea>' +
      '<div class="ol-compose-foot"><button class="btn primary" id="cmp-send">' + icon('send', 14) + ' 发送</button><button class="btn" id="cmp-draft">保存草稿</button><button class="btn" id="cmp-attach">' + icon('attach', 14) + ' 附加</button><span class="muted" style="margin-left:auto;font-size:10.5px">本地示例，不会真正发出</span></div>';
    document.body.appendChild(el); this.composeEl = el;
    qs('#cmp-close', el).onclick = () => this.closeCompose();
    qs('#cmp-attach', el).onclick = async () => {
      const file = await pickFile();
      if (!file) return;
      if (file.size > 8 * 1024 * 1024) { this.shell.toast('附件上限 8 MB（本地演示）', 'warn'); return; }
      const data = await readFileDataUrl(file);
      this.composeAttachments.push({ name: file.name, size: file.size, data });
      this.renderComposeAttachments();
    };
    qs('#cmp-draft', el).onclick = () => this.saveCompose('drafts');
    qs('#cmp-send', el).onclick = () => this.saveCompose('sent');
    setTimeout(() => qs('#cmp-to', el).focus(), 30);
  }
  saveCompose(folder) {
    const to = qs('#cmp-to', this.composeEl).value.trim();
    const subject = qs('#cmp-subject', this.composeEl).value.trim() || '（无主题）';
    const body = qs('#cmp-body', this.composeEl).value;
    if (!to && folder === 'sent') { this.shell.toast('请填写收件人', 'warn'); return; }
    const acct = this.accounts.find(a => a.id === this.account) || { name: '本地用户', email: 'me@example.com' };
    this.payload.messages.push({ id: mid(), folder, account: this.account, from: acct.name, email: acct.email, to, subject, preview: body.slice(0, 90), body: '<p>' + esc(body).replace(/\n/g, '<br>') + '</p>', date: new Date().toISOString(), read: true, flagged: false, hasAttachment: this.composeAttachments.length > 0, attachments: this.composeAttachments.slice() });
    this.closeCompose(); this.folder = folder; this.activeId = null; this.renderFolders(); this.renderList(); this.renderReading(); this._save();
    this.shell.toast(folder === 'sent' ? '邮件已放入「已发送」' : '草稿已保存');
  }
  renderComposeAttachments() {
    const row = qs('#cmp-attach-row', this.composeEl);
    const list = qs('#cmp-attach-list', this.composeEl);
    if (!row || !list) return;
    row.style.display = this.composeAttachments.length ? 'flex' : 'none';
    list.innerHTML = this.composeAttachments.map((a, i) => '<span class="ol-attach">' + icon('attach', 12) + esc(a.name) + ' <button data-att-remove="' + i + '" title="移除">×</button></span>').join('');
    list.querySelectorAll('[data-att-remove]').forEach(b => b.onclick = () => { this.composeAttachments.splice(Number(b.dataset.attRemove), 1); this.renderComposeAttachments(); });
  }

  attachmentsHtml(m) {
    const list = Array.isArray(m.attachments) ? m.attachments : [];
    if (!list.length) return '';
    return '<div class="ol-attachments"><b>附件</b>' + list.map(a => {
      const size = Math.max(1, Math.round((a.size || 0) / 1024)) + ' KB';
      const inner = icon('attach', 12) + esc(a.name) + ' <small>' + size + '</small>';
      return a.data ? '<a class="ol-attach" download="' + esc(a.name) + '" href="' + esc(a.data) + '">' + inner + '</a>' : '<span class="ol-attach">' + inner + '</span>';
    }).join('') + '</div>';
  }

  closeCompose() { if (this.composeEl) { this.composeEl.remove(); this.composeEl = null; } }

  setView(view) { this.view = view; this.payload.view = view; this.renderFolders(); this.renderList(); this.renderReading(); if (view === 'calendar') this.renderCalendar(); this._save(); }

  renderCalendar() {
    this.titleEl.textContent = '日历'; this.subEl.textContent = '2026 年 10 月';
    const first = new Date(2026, 9, 1); const startDow = (first.getDay() + 6) % 7;
    const days = 31; const cells = [];
    const prevMonthDays = new Date(2026, 9, 0).getDate();
    for (let i = startDow - 1; i >= 0; i--) cells.push({ day: prevMonthDays - i, other: true });
    for (let d = 1; d <= days; d++) cells.push({ day: d, other: false });
    while (cells.length % 7) cells.push({ day: cells.length - startDow - days + 1, other: true });
    const events = this.payload.calendar || [];
    this.listEl.innerHTML = '<div class="ol-calendar"><div class="cal-grid">' + ['一','二','三','四','五','六','日'].map(d => '<div class="dow">' + d + '</div>').join('') +
      cells.map(c => {
        const date = c.other ? '' : '2026-10-' + String(c.day).padStart(2, '0');
        const evs = date ? events.filter(e => e.date === date) : [];
        return '<div class="day' + (!c.other && c.day === 17 ? ' today' : '') + '" data-date="' + date + '"><div class="n">' + c.day + '</div>' + evs.map(e => '<div class="evt" title="' + esc(e.time + ' ' + e.title) + '">' + esc(e.time) + ' ' + esc(e.title) + '</div>').join('') + '</div>';
      }).join('') + '</div></div>';
    this.listEl.querySelectorAll('[data-date]').forEach(cell => cell.onclick = () => {
      const date = cell.dataset.date; if (!date) return;
      const title = prompt('在 ' + date + ' 添加日程', '新日程'); if (!title) return;
      this.payload.calendar.push({ id: 'e-' + Date.now(), date, time: '09:00', title });
      this.renderCalendar(); this._save();
    });
    this.readingEl.innerHTML = '<div class="ol-calendar"><h2 style="margin-top:0">本月日程</h2>' + events.map(e => '<div style="display:flex;gap:12px;padding:10px 0;border-bottom:1px solid #edebe9"><b style="width:92px;color:#0f6cbd">' + esc(e.date) + '</b><span>' + esc(e.time) + ' · ' + esc(e.title) + '</span></div>').join('') + '<p class="muted" style="margin-top:14px">点击左侧日历中的日期可以添加日程。</p></div>';
  }

  exec(cmd, arg, el) {
    switch (cmd) {
      case 'save': return this.save(false);
      case 'new': return this.openCompose();
      case 'new-meeting': return this.meetingDialog();
      case 'reply': return this.active ? this.openCompose('reply', this.active) : this.shell.toast('先选择一封邮件', 'warn');
      case 'forward': return this.active ? this.openCompose('forward', this.active) : this.shell.toast('先选择一封邮件', 'warn');
      case 'delete': if (this.active) { this.active.folder = 'deleted'; this.activeId = null; this.renderList(); this.renderReading(); this.renderFolders(); this._save(); } return;
      case 'archive': if (this.active) { this.active.folder = 'archive'; this.activeId = null; this.renderList(); this.renderReading(); this.renderFolders(); this._save(); } return;
      case 'flag': if (this.active) { this.active.flagged = !this.active.flagged; this.renderList(); this._save(); } return;
      case 'unread': if (this.active) { this.active.read = false; this.renderList(); this.renderFolders(); this._save(); } return;
      case 'mark-read': if (this.active) { this.active.read = true; this.renderList(); this.renderFolders(); this._save(); } return;
      case 'refresh': return this.shell.toast('本地邮箱已是最新');
      case 'calendar': return this.setView('calendar');
      case 'mail': return this.setView('mail');
      case 'rules': return this.rulesDialog();
      case 'apply-rules': return this.applyRules();
      case 'settings': return this.shell.openBackstage('options');
      case 'help': return this.shell.help();
      default: return this.shell.toast('「' + cmd + '」尚未实现（已登记在保真度台账）。');
    }
  }

  meetingDialog() {
    const acct = this.accounts.find(a => a.id === this.account) || { name: '本地用户', email: 'me@example.com' };
    this.shell.dialog({
      title: '新建会议', wide: false,
      body: '<div class="field"><label>主题</label><div class="grow"><input class="office-input" id="mt-subject" value="会议" style="width:100%"></div></div>' +
        '<div class="field"><label>日期</label><div class="grow"><input class="office-input" id="mt-date" type="date" value="2026-10-17"><input class="office-input" id="mt-time" type="time" value="16:00"></div></div>' +
        '<div class="field"><label>地点</label><div class="grow"><input class="office-input" id="mt-location" value="线上会议" style="width:100%"></div></div>' +
        '<div class="field"><label>参加者</label><div class="grow"><input class="office-input" id="mt-attendees" placeholder="a@example.com, b@example.com" style="width:100%"></div></div>',
      footer: [{ label: '取消' }, { label: '创建邀请', primary: true, action: (d) => {
        const subject = qs('#mt-subject', d.el).value.trim() || '会议';
        const date = qs('#mt-date', d.el).value || '2026-10-17';
        const time = qs('#mt-time', d.el).value || '16:00';
        const location = qs('#mt-location', d.el).value.trim();
        const attendees = qs('#mt-attendees', d.el).value.trim();
        this.payload.calendar.push({ id: 'e-' + Date.now(), date, time, title: subject, location, attendees });
        this.payload.messages.push({ id: mid(), folder: 'sent', account: this.account, from: acct.name, email: acct.email, to: attendees || '（未指定）', subject: '会议邀请：' + subject, preview: date + ' ' + time + ' · ' + location, body: '<p><b>时间：</b>' + esc(date + ' ' + time) + '<br><b>地点：</b>' + esc(location) + '<br><b>参加者：</b>' + esc(attendees) + '</p>', date: new Date().toISOString(), read: true, flagged: false, hasAttachment: false });
        this.setView('calendar'); this._save(); this.shell.toast('会议邀请已创建并写入日历');
      } }]
    });
  }

  rulesDialog() {
    const rules = this.payload.rules || [];
    const body = h('div', {});
    body.innerHTML = '<p class="hint" style="margin-top:0">规则只在本机邮箱内执行；当前没有真实收信，可在新建邮件后手动应用。</p>' +
      '<div id="rule-list"></div>' +
      '<div class="field"><label>条件</label><div class="grow"><select class="office-input" id="rule-field"><option value="subject">主题包含</option><option value="from">发件人包含</option></select><input class="office-input" id="rule-text" placeholder="关键词" style="width:120px"></div></div>' +
      '<div class="field"><label>移动到</label><div class="grow"><select class="office-input" id="rule-folder">' + FOLDERS.map(f => '<option value="' + f.id + '">' + f.name + '</option>').join('') + '</select></div></div>';
    const render = () => {
      const list = qs('#rule-list', body);
      list.innerHTML = rules.length ? rules.map((r, i) => '<div class="ppt-pane-sec" style="display:flex;justify-content:space-between;align-items:center"><span>' + (r.field === 'from' ? '发件人' : '主题') + '包含 “' + esc(r.text) + '” → ' + esc((FOLDERS.find(f => f.id === r.folder) || {}).name || r.folder) + '</span><button class="btn btn-sm" data-del-rule="' + i + '">删除</button></div>').join('') : '<p class="muted">还没有规则。</p>';
      list.querySelectorAll('[data-del-rule]').forEach(b => b.onclick = () => { rules.splice(Number(b.dataset.delRule), 1); this._save(); render(); });
    };
    render();
    this.shell.dialog({
      title: '规则和通知', wide: true, body,
      footer: [{ label: '应用规则', action: () => { this.applyRules(); return false; } }, { label: '取消' }, { label: '添加', primary: true, keepOpen: true, action: () => {
        const text = qs('#rule-text', body).value.trim(); if (!text) return false;
        rules.push({ field: qs('#rule-field', body).value, text, folder: qs('#rule-folder', body).value });
        qs('#rule-text', body).value = ''; this._save(); render();
      } }]
    });
  }

  applyRules() {
    const rules = this.payload.rules || [];
    if (!rules.length) { this.shell.toast('还没有规则', 'warn'); return; }
    let moved = 0;
    for (const m of this.payload.messages) {
      if (m.folder !== 'inbox') continue;
      for (const r of rules) {
        const hay = String(r.field === 'from' ? m.from + ' ' + m.email : m.subject).toLowerCase();
        if (hay.includes(String(r.text).toLowerCase())) { m.folder = r.folder; moved++; break; }
      }
    }
    this.renderFolders(); this.renderList(); this.renderReading(); this._save();
    this.shell.toast('规则已应用：移动 ' + moved + ' 封');
  }

  async save(silent = false) {
    this.payload.folder = this.folder; this.payload.active = this.activeId; this.payload.view = this.view; this.payload.account = this.account;
    this.shell.setSaveState('saving');
    try { const res = await updateDocument(this.doc.id, { name: this.doc.name, payload: this.payload }); this.doc = res.document || this.doc; this.shell.setSaveState('saved'); if (!silent) this.shell.toast('已保存到本机服务端'); return true; }
    catch (err) { this.shell.setSaveState('error', '保存失败：' + err.message); if (!silent) this.shell.toast('保存失败：' + err.message, 'error'); return false; }
  }
  async saveAs() { const name = await this.shell.prompt('邮箱名称', this.doc.name, '另存为'); if (!name) return; try { const res = await createDocument(KIND, name, this.payload); this.doc = res.document; touchRecent(this.doc); this.shell.setDocName(this.doc.name); location.hash = '#/outlook/' + this.doc.id; } catch (err) { this.shell.toast('另存为失败：' + err.message, 'error'); } }
  async close() { const ok = await this.save(true); if (!ok) { const leave = await this.shell.confirm('邮箱没有保存成功，仍要关闭吗？'); if (!leave) return; } location.hash = '#/'; }
  async newFromTemplate(id) { const tpl = TEMPLATES.find(t => t.id === id) || TEMPLATES[0]; try { const res = await createDocument(KIND, tpl.id === 'blank' ? '邮箱1' : tpl.name, createPayload(tpl.id)); touchRecent(res.document); location.hash = '#/outlook/' + res.document.id; } catch (err) { this.shell.toast('新建失败：' + err.message, 'error'); } }
  async openDoc(id) { if (!id || id === '__recent__') { this.shell.renderBackstage('open', qs('.bs-main', this.shell.backstageEl)); return; } try { const res = await getDocument(id); touchRecent(res.document); location.hash = '#/outlook/' + res.document.id; } catch (_) {} }
  async loadRecent() { try { const res = await listDocuments(KIND); this.recentDocs = (res.documents || []).filter(d => d.id !== this.doc.id); this.shell.recentDocs = this.recentDocs; } catch (_) { this.recentDocs = []; } }
  print() { this.save(true); setTimeout(() => window.print(), 120); }
  printPreview() { return this.active ? '<h3>' + esc(this.active.subject) + '</h3><p>' + esc(this.active.from) + '</p>' + (this.active.body || '').slice(0, 1600) : '<p>未选择邮件。</p>'; }
  info() { return [['邮箱名称', esc(this.doc.name)], ['邮件总数', String(this.messages.length)], ['未读', String(this.messages.filter(m => !m.read).length)], ['日程', String((this.payload.calendar || []).length)], ['修改时间', fmtDate(this.doc.updated_at)], ['格式', 'Office 2019 Outlook 网页格式（JSON）']]; }
  exports() { return [{ id: 'html', name: '网页 (.html)', desc: '导出当前邮件' }, { id: 'pdf', name: 'PDF（打印）', desc: '调用浏览器打印' }]; }
  exportAs(id) { if (id === 'pdf') return this.print(); if (id === 'html' && this.active) { const html = '<!doctype html><html><head><meta charset="utf-8"><title>' + esc(this.active.subject) + '</title><style>body{font-family:Calibri,"Noto Sans SC",sans-serif;max-width:760px;margin:40px auto;line-height:1.7;padding:0 20px}</style></head><body><h1>' + esc(this.active.subject) + '</h1><p><b>' + esc(this.active.from) + '</b> &lt;' + esc(this.active.email) + '&gt;<br>' + fmtDate(this.active.date) + '</p><hr>' + (this.active.body || '') + '</body></html>'; return download(this.active.subject + '.html', html, 'text/html;charset=utf-8'); } }
  share() { navigator.clipboard.writeText(location.href).then(() => this.shell.toast('链接已复制')).catch(() => this.shell.toast('浏览器拒绝访问剪贴板', 'warn')); }
  setTheme(theme) { this.theme = theme; localStorage.setItem('office2019.theme', theme); this.shell.applyTheme(theme); this.shell.openBackstage('options'); }
  getTheme() { return this.theme; }
  setOption(key, value) { if (key === 'autosave') localStorage.setItem('office2019.autosave', value ? '1' : '0'); }
  clearLocal() { localStorage.removeItem('office2019.recent.v1'); this.shell.toast('已清除浏览器本地缓存'); }
}

function normalizePayload(p) {
  if (!p || !Array.isArray(p.messages)) return createPayload('blank');
  if (!Array.isArray(p.calendar)) p.calendar = [];
  if (!Array.isArray(p.rules)) p.rules = [];
  if (!Array.isArray(p.accounts) || !p.accounts.length) p.accounts = [{ id: 'local', name: '本地用户', email: 'me@example.com' }];
  if (!p.account) p.account = p.accounts[0].id;
  return p;
}
function readFileDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('read_failed'));
    reader.readAsDataURL(file);
  });
}

function avatarColor(name) {
  const colors = ['#0f6cbd', '#2b579a', '#217346', '#b7472a', '#7719aa', '#8a8886'];
  let h = 0; for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) % colors.length;
  return colors[h];
}
function buildTabs() {
  return [
    { id: 'home', label: '开始', groups: [
      { label: '新建', items: [big('new', 'email', '新建邮件'), big('new-meeting', 'calendar', '新建会议'), big('reply', 'reply', '回复'), big('forward', 'forward', '转发')] },
      { label: '删除', items: [big('delete', 'trash', '删除'), big('archive', 'archive', '存档'), big('junk', 'junk', '垃圾邮件')] },
      { label: '响应', items: [big('flag', 'flag', '标记'), big('unread', 'mark', '标记未读'), big('mark-read', 'accept', '标记已读')] },
      { label: '移动', items: [big('move', 'folder', '移动'), big('rules', 'rules', '规则')] },
      { label: '查找', items: [big('search', 'search', '搜索'), big('filter', 'filter', '筛选')] }
    ] },
    { id: 'send', label: '发送 / 接收', groups: [
      { label: '发送和接收', items: [big('send-receive', 'refresh', '发送/接收所有文件夹'), big('sync', 'refresh', '更新文件夹')] },
      { label: '连接', items: [big('offline', 'link', '离线工作'), big('work-offline', 'database', '工作离线')] }
    ] },
    { id: 'folder', label: '文件夹', groups: [
      { label: '新建', items: [big('new-folder', 'folder', '新建文件夹'), big('new-search', 'search', '新建搜索文件夹')] },
      { label: '清理', items: [big('cleanup', 'eraser', '清理旧项目'), big('recover', 'trash', '恢复已删除项目')] }
    ] },
    { id: 'view', label: '视图', groups: [
      { label: '当前视图', items: [big('mail', 'email', '邮件'), big('calendar', 'calendar', '日历')] },
      { label: '布局', items: [big('reading-pane', 'columns', '阅读窗格'), big('conversation', 'comment', '对话')] },
      { label: '排列', items: [big('sort', 'sort', '排序'), big('filter', 'filter', '筛选')] }
    ] },
    { id: 'help', label: '帮助', groups: [{ label: '帮助', items: [big('help', 'help', '帮助')] }] }
  ];
}

export const OUTLOOK_APP = { kind: KIND, label: APP_LABEL, templates: TEMPLATES, createPayload, App: OutlookApp, color: '#0f6cbd', letter: 'O' };
