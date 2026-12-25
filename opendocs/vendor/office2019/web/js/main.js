/* Office 2019 网页版 · 启动与路由 */
import { initApi, api, getDocument, createDocument, touchRecent } from './core/api.js';
import { APPS } from './apps/registry.js';
import { Hub } from './apps/hub.js';
import { runSelftest } from './selftest.js';

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/office/sw.js').catch(() => {}));
}

const root = document.getElementById('root');
let current = null;
let seq = 0;

function setBootError(err) {
  const boot = document.getElementById('boot');
  if (boot) boot.innerHTML = '<div style="max-width:560px;text-align:center;line-height:1.7"><div style="font-size:20px;color:#201f1e;margin-bottom:8px">Office 2019 无法启动</div><div style="color:#a4262c">' + (err && err.message ? err.message : String(err)) + '</div><p style="color:#605e5c">请刷新页面重试；如果问题持续，检查服务端 /office-api/health。</p></div>';
}

async function route() {
  const my = ++seq;
  if (current && current.destroy) { try { current.destroy(); } catch (_) {} }
  current = null;
  const raw = location.hash.replace(/^#\/?/, '');
  const [kind, id] = raw.split('/');
  try {
    if (!kind) {
      document.title = 'Office 2019 网页版';
      const hub = new Hub({ config: api.config });
      current = hub;
      hub.mount(root);
      return;
    }
    const app = APPS[kind];
    if (!app) { location.hash = '#/'; return; }
    let doc;
    if (id) {
      const res = await getDocument(id);
      if (my !== seq) return;
      doc = res.document;
    } else {
      const tpl = app.templates[0];
      const payload = app.createPayload(tpl.id);
      const res = await createDocument(kind, tpl.id === 'blank' ? (kind === 'word' ? '文档1' : kind === 'excel' ? '工作簿1' : kind === 'powerpoint' ? '演示文稿1' : tpl.name) : tpl.name, payload);
      doc = res.document;
      history.replaceState(null, '', '#/' + kind + '/' + doc.id);
    }
    document.title = doc.name + ' - ' + app.label + ' - Office 2019';
    const appEl = new app.App({ doc, config: api.config, registry: APPS });
    current = appEl;
    if (my === seq) appEl.mount(root);
    touchRecent(doc);
  } catch (err) {
    console.error(err);
    if (my !== seq) return;
    root.innerHTML = '<div style="height:100%;display:flex;align-items:center;justify-content:center;background:#f3f2f1"><div style="max-width:520px;text-align:center;font:13px/1.8 \'Segoe UI\',sans-serif;color:#605e5c"><div style="font-size:44px;color:#c8c6c4;margin-bottom:8px">:(</div><div style="font-size:18px;color:#201f1e">无法打开这个文档</div><p>' + (err && err.message ? err.message : String(err)) + '</p><button class="btn primary" onclick="location.hash=\'#/\';location.reload()">返回 Office 中心</button></div></div>';
  }
}

async function boot() {
  try {
    await initApi();
    await route();
    if (new URLSearchParams(location.search).get('selftest') === '1') setTimeout(() => runSelftest(), 350);
    const bootEl = document.getElementById('boot');
    if (bootEl) { bootEl.style.opacity = '0'; bootEl.style.transition = 'opacity .2s'; setTimeout(() => bootEl.remove(), 220); }
  } catch (err) {
    console.error(err);
    setBootError(err);
  }
}

window.addEventListener('hashchange', () => { if (api.config) route(); });
function recordError(msg) {
  console.error(msg);
  const el = document.getElementById('js-errors');
  if (el) el.textContent += String(msg) + '\n';
}
window.addEventListener('error', (ev) => { recordError('window error: ' + (ev.error && ev.error.stack ? ev.error.stack : ev.message)); });
window.addEventListener('unhandledrejection', (ev) => { recordError('unhandled rejection: ' + (ev.reason && ev.reason.stack ? ev.reason.stack : ev.reason)); });
boot();
