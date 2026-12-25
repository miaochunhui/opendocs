/* 浏览器内自检：只读 DOM + 真实 API，结果写入 #selftest-output */
const wait = (ms) => new Promise(r => setTimeout(r, ms));

export async function runSelftest() {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 240) });
  try {
    add('css_loaded', getComputedStyle(document.body).fontFamily.includes('Segoe UI'), getComputedStyle(document.body).fontFamily);
    const root = document.getElementById('root');
    add('root_mounted', !!root && root.children.length > 0, root ? root.children.length + ' children' : 'missing');
    const app = document.body.dataset.app || '';
    add('app_dataset', !!app, app);
    const health = await fetch('/office-api/health', { cache: 'no-store' }).then(r => r.json());
    add('api_health', health && health.status === 'ok' && health.app === 'office2019', JSON.stringify({ status: health.status, edition: health.edition }));
    const config = await fetch('/office-api/config', { cache: 'no-store' }).then(r => r.json());
    add('api_config', !!config && Array.isArray(config.kinds) && config.kinds.length === 7, (config.kinds || []).join(','));
    if (app === 'hub') {
      add('hub_tiles', document.querySelectorAll('.app-tile').length === 7, document.querySelectorAll('.app-tile').length);
      add('hub_templates', document.querySelectorAll('.tpl-card').length >= 4, document.querySelectorAll('.tpl-card').length);
      add('hub_recent', document.querySelectorAll('.recent-item').length >= 3, document.querySelectorAll('.recent-item').length);
      add('hub_logo', !!document.querySelector('.hub-logo'), 'Office 2019');
    } else if (app === 'word') {
      await wait(150);
      add('word_pages', document.querySelectorAll('.word-page').length >= 1, document.querySelectorAll('.word-page').length);
      const text = Array.from(document.querySelectorAll('.page-body')).map(x => x.textContent).join(' ');
      add('word_content', text.includes('欢迎') || text.length > 80, text.slice(0, 40));
      add('word_ruler', !!document.querySelector('.word-ruler') && document.querySelector('.word-ruler').getBoundingClientRect().width > 100, 'ruler');
      add('word_editable', document.querySelector('.page-body') && document.querySelector('.page-body').isContentEditable, 'contenteditable');
      add('word_ribbon', document.querySelectorAll('.ribbon-group').length >= 5, document.querySelectorAll('.ribbon-group').length);
      add('word_status', (document.querySelector('.statusbar') || {}).textContent.includes('页'), (document.querySelector('.statusbar') || {}).textContent.slice(0, 60));
    } else if (app === 'excel') {
      await wait(200);
      add('excel_cells', document.querySelectorAll('td.cell').length >= 2000, document.querySelectorAll('td.cell').length);
      const e12 = document.querySelector('td[data-r="11"][data-c="4"]');
      const e12n = e12 ? parseFloat(e12.textContent.replace(/[^0-9.]/g, '')) : NaN;
      add('excel_formula_value', Math.abs(e12n - 2171000) < 0.01, e12 ? e12.textContent : 'missing');
      add('excel_chart', document.querySelectorAll('.excel-chart').length >= 1, document.querySelectorAll('.excel-chart').length);
      add('excel_selection', !!document.querySelector('td.cell.sel'), 'selected');
      add('excel_sheetbar', document.querySelectorAll('.sheet-tab').length >= 1, document.querySelectorAll('.sheet-tab').length);
    } else if (app === 'powerpoint') {
      await wait(250);
      add('ppt_thumbs', document.querySelectorAll('.ppt-thumb').length >= 2, document.querySelectorAll('.ppt-thumb').length);
      add('ppt_elements', document.querySelectorAll('#ppt-canvas .slide-el').length >= 2, document.querySelectorAll('#ppt-canvas .slide-el').length);
      add('ppt_stage', document.querySelector('#ppt-stage').getBoundingClientRect().width > 200, document.querySelector('#ppt-stage').getBoundingClientRect().width);
      add('ppt_notes', !!document.querySelector('#ppt-notes'), 'notes');
      add('ppt_layouts', document.querySelectorAll('.ppt-layout').length >= 4, document.querySelectorAll('.ppt-layout').length);
    } else if (app === 'onenote') {
      await wait(250);
      add('onenote_pages', document.querySelectorAll('.on-page-item').length >= 1, document.querySelectorAll('.on-page-item').length);
      add('onenote_sections', document.querySelectorAll('.on-sec').length >= 1, document.querySelectorAll('.on-sec').length);
      add('onenote_editor', (document.querySelector('#on-editor') || {}).textContent.includes('Office'), (document.querySelector('#on-editor') || {}).textContent.slice(0, 30));
      add('onenote_title', (document.querySelector('#on-title') || {}).textContent.length > 0, (document.querySelector('#on-title') || {}).textContent);
    } else if (app === 'outlook') {
      await wait(250);
      add('outlook_mail', document.querySelectorAll('.mail-item').length >= 3, document.querySelectorAll('.mail-item').length);
      add('outlook_folders', document.querySelectorAll('.ol-folder').length >= 5, document.querySelectorAll('.ol-folder').length);
      add('outlook_reading', !!document.querySelector('#ol-reading'), 'reading pane');
      add('outlook_new', !!document.querySelector('#ol-new'), 'new mail');
    }
  } catch (err) {
    add('selftest_exception', false, err && err.message ? err.message : String(err));
  }
  const failed = checks.filter(c => !c.ok).length;
  const report = { verdict: failed ? 'FAIL' : 'PASS', checks, passed: checks.length - failed, failed, time: new Date().toISOString() };
  const out = document.getElementById('selftest-output');
  if (out) out.textContent = JSON.stringify(report);
  window.__OFFICE2019_SELFTEST__ = report;
  return report;
}
