'use strict';
// Opens every page of the site at every login level, on a desktop and a phone
// screen, clicks through the page's tabs, and reports what goes wrong. Run it
// before pushing a change:
//
//   node scripts/check-pages.js               every page (about a minute)
//   node scripts/check-pages.js manus budget  only these pages
//
// It works on a throwaway copy of this folder, uncommitted changes included,
// so nothing here or on matematikrevy.dk is changed. The copy gets the live
// site's public data files (downloaded without a login) and made-up private
// content, saved through update-data.php, so the common saves are checked too.
//
// Reported: script errors, error answers from the server, PHP warnings, pages
// with nothing on them, pages that scroll sideways, and saves that fail. It
// can't tell whether a page looks right or a button does the right thing, so
// still try the thing you changed.
//
// Needs PHP, git, an internet connection and Playwright with its browser
// (once: npx playwright install chromium).

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const REPO = path.join(__dirname, '..');
const LIVE_SITE = 'https://matematikrevy.dk';
// The files embed-scenes.js reads. Not posts, masterplan and fravaer: those
// need a login, so the copy gets made-up ones.
const PUBLIC_DATA = ['archive', 'bosses', 'calendar', 'cast', 'config', 'gantt',
  'lokaler', 'manuscripts', 'program', 'revyugen', 'scenes', 'wiki'];
const LEVELS = ['public', 'satyr', 'revyst', 'boss', 'admin'];
// PDFs, pictures and recordings aren't copied, so a page asking for one gets
// a 404 that says nothing about the code.
const NOT_COPIED = /^\/(archive|posts|wiki)\//;
// The copy is in the same state as the live site. Between two revyer, or with
// the uploads closed, the server is right to refuse some of the saves.
const RIGHT_TO_REFUSE = ['no_production', 'uploads_closed', 'uploads_paused'];

const passwordFor = (level) => (level === 'public' ? '' : 'check-' + level);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// problem text -> the places it was seen
const problems = new Map();
function report(text, where) {
  if (!problems.has(text)) problems.set(text, new Set());
  problems.get(text).add(where);
}

// ── The throwaway copy ───────────────────────────────────────

async function buildCopy(dir) {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0');
  for (const file of files) {
    // A file deleted but not committed yet is still listed.
    if (!file || file.startsWith('archive/') || !fs.existsSync(path.join(REPO, file))) continue;
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(REPO, file), path.join(dir, file));
  }
  // Same places as in the web container (Dockerfile.site).
  fs.copyFileSync(path.join(dir, 'server/update-data.php'), path.join(dir, 'update-data.php'));
  fs.copyFileSync(path.join(dir, 'server/config.docker.php'), path.join(dir, 'config.php'));

  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  await Promise.all(PUBLIC_DATA.map(async (name) => {
    const res = await fetch(`${LIVE_SITE}/data/${name}.json`)
      .catch(() => { throw new Error(`no answer from ${LIVE_SITE} (is there an internet connection?)`); });
    if (!res.ok) throw new Error(`${LIVE_SITE}/data/${name}.json answered ${res.status}`);
    fs.writeFileSync(path.join(dir, 'data', name + '.json'), await res.text());
  }));
  const writeData = (name, value) =>
    fs.writeFileSync(path.join(dir, 'data', name + '.json'), JSON.stringify(value, null, 2) + '\n');
  writeData('posts', { posts: [] });
  writeData('fravaer', { rows: [{ id: 'f0000000000a1', name: 'Test Testesen', days: {} }], connection: null });
  writeData('masterplan', {
    plans: [{
      id: 'test', year: 2026, label: 'Test', ansvarLabels: ['Ansvar 1', 'Ansvar 2'],
      tabs: {
        blok4: [
          { id: 'g1', type: 'group', title: 'Gruppe' },
          { id: 'r1', type: 'task', emne: 'Praktisk', todo: 'Koordinator', beskrivelse: 'Test', ansvarA: 'A', ansvarB: 'B', status: 'igang' },
        ],
        august: [], blok1: [], revyen: [], efterrevyen: [],
      },
    }],
  });

  execFileSync('node', ['scripts/embed-scenes.js'], { cwd: dir, stdio: 'pipe' });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// PHP's own server, set up like the container: config.docker.php reads the
// folders and passwords from the environment.
async function startServer(dir) {
  const priv = path.join(dir, 'private');
  const env = { ...process.env, PHP_CLI_SERVER_WORKERS: '6', TMPDIR: path.join(priv, 'tmp'), SITE_DATA_DIR: dir };
  fs.mkdirSync(env.TMPDIR, { recursive: true });
  const config = fs.readFileSync(path.join(dir, 'config.php'), 'utf8');
  for (const [, name] of config.matchAll(/define\('([A-Z]+_DATA_DIR)'/g)) {
    if (name === 'SITE_DATA_DIR') continue;
    env[name] = path.join(priv, name.toLowerCase());
    fs.mkdirSync(env[name], { recursive: true });
  }
  // Videoer refuses to write unless its disk is mounted, which this file shows.
  fs.writeFileSync(path.join(env.VIDEOER_DATA_DIR, '.matrevy-volume'), '');
  for (const level of LEVELS.slice(1)) env[level.toUpperCase() + '_PASSWORD'] = passwordFor(level);

  const port = await freePort();
  // detached: its workers outlive it, so stopServer() stops the whole group.
  const proc = spawn('php', ['-d', 'display_errors=0', '-d', 'log_errors=1', '-d', 'post_max_size=40M',
    '-S', `127.0.0.1:${port}`, 'server/dev-router.php'], { cwd: dir, env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const server = { proc, url: `http://127.0.0.1:${port}`, log: '', failed: null };
  proc.stderr.on('data', (chunk) => { server.log += chunk; });
  proc.once('error', (err) => { server.failed = err; });
  for (let i = 0; i < 50; i++) {
    if (server.failed) throw new Error(`could not start php: ${server.failed.message}`);
    try {
      await fetch(server.url + '/js/site.js', { method: 'HEAD' });
      return server;
    } catch (e) { await wait(100); }
  }
  stopServer(server);
  throw new Error('the PHP server did not answer:\n' + server.log);
}

function stopServer(server) {
  if (!server || !server.proc.pid) return;
  try { process.kill(-server.proc.pid); } catch (e) { server.proc.kill(); }
}

// ── Made-up content, saved the way the pages save it ─────────

async function fillWithContent(dir, server) {
  let saves = 0;
  // Every call must answer ok, so this also checks that saving works.
  const call = async (action, fields = {}, level = 'admin') => {
    const what = action === 'save' ? `save ${fields.resource}` : action;
    const res = await fetch(server.url + '/update-data.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, password: passwordFor(level), ...fields }),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* reported below */ }
    if (data && RIGHT_TO_REFUSE.includes(data.error)) return {};
    if (!data || data.ok !== true) {
      report(`${what}: the server answered ${res.status} ${text.slice(0, 120)}`, 'saving as ' + level);
      return {};
    }
    saves++;
    return data;
  };
  const readData = (name) => JSON.parse(fs.readFileSync(path.join(dir, 'data', name + '.json'), 'utf8'));
  const base64 = (text) => Buffer.from(text).toString('base64');
  const pdf = base64('%PDF-1.4\n% test\n');
  const today = new Date().toISOString().slice(0, 10);
  // Empty between two productions, when the newest revy in the archive does.
  const folder = readData('config').currentProductionFolder || readData('archive').years[0].folder;

  for (const level of LEVELS.slice(1)) {
    const { level: got } = await call('login', {}, level);
    if (got !== level) report(`login: the ${level} password gave ${got}`, 'saving as ' + level);
  }

  // Each area on its own, so they can run at the same time.
  const areas = {
    async publicData() {
      // Saving a file back unchanged has to be accepted.
      for (const resource of ['archive', 'bosses', 'calendar', 'config', 'gantt', 'revyugen', 'wiki', 'masterplan', 'fravaer', 'lokaler']) {
        await call('save', { resource, payload: readData(resource) });
      }
      await call('posts_create', { author: 'Test', title: 'Opslag', text: '<p>Hej <b>alle</b></p>' }, 'revyst');
    },
    async budget() {
      const { budgetId } = await call('budget_create_year', { year: 2099, label: 'Test' });
      await call('budget_set_active_year', { budgetId });
      const sheet = await call('budget_read', { budgetId }, 'boss');
      const category = (sheet.categories?.expense || []).map((c) => c.key).find((key) => key !== 'stregnskab');
      const request = { category, amount: 50, name: 'Test', phone: '12345678', comment: '', receiptBase64: pdf, receiptExt: 'pdf' };
      const { id } = await call('budget_submit', request, 'satyr');
      await call('budget_submit', request, 'revyst');
      await call('budget_approve', { id, paidBy: 'Test', transfer: 50, settled: true, date: today });
      await call('budget_expense_add', { category, amount: 20, date: today, paidBy: 'Test' });
      await call('streg_upsert_row', { navn: 'Test', counts: {}, paid: false });
    },
    async forms() {
      const sections = [{ id: 's1', title: 'Del', description: '', fields: [
        { id: 'navn', type: 'text', label: 'Navn', required: true },
        { id: 'mad', type: 'text', label: 'Mad' }] }];
      const { id } = await call('forms_save', { title: 'Test', status: 'open', visibility: 'boss', sections }, 'boss');
      await call('forms_submit', { formId: id, answers: { navn: 'Test', mad: 'Alt' } }, 'revyst');
      await call('templates_save', { title: 'Skabelon', description: '', sections }, 'boss');
    },
    async faellesspisning() {
      const year = today.slice(0, 4);
      await call('faelles_set_period', { startDate: `${year}-01-01`, endDate: `${year}-12-31` }, 'boss');
      await call('faelles_add_day', { title: 'Ekstra', date: today }, 'boss');
      await call('faelles_upsert_row', { answers: { navn: 'Test' }, dayOverrides: {} }, 'boss');
    },
    async band() {
      const { row } = await call('band_upsert_row', { folder, row: { type: 'song', originaltitel: 'Sang', revytitel: 'Test' } });
      await call('band_upload_file', { folder, rowId: row?.id, name: 'Trompet.pdf', contentBase64: pdf });
      await call('band_leadsheet_save', { folder, rowId: row?.id, sheet: { title: 'Test', elements: [] } });
      return `leadsheet?revy=${folder}&song=${row?.id}`;
    },
    async kostume() {
      await call('kostume_upsert_row', { folder, row: { navn: 'Test' } });
    },
    async rekvisitten() {
      await call('rekvisit_add_day', { folder, date: today, title: 'Dag' });
      const { sheets } = await call('rekvisit_read', { folder });
      for (const sheet of Object.keys(sheets || {}).filter((key) => sheets[key].rows)) {
        await call('rekvisit_set_note', { folder, sheet, note: 'Note' });
      }
    },
    async ninjas() {
      await call('ninjas_upsert_extra_row', { folder, row: { title: 'Pause', act: '1', afterKey: null } });
      const scene = readData('scenes').acts.flatMap((act) => act.scenes || []).find((s) => s.schedulable !== false && !/^pool/.test(s.id));
      if (!scene) return; // between two productions
      const rowKey = scene.uid || 'id:' + scene.id;
      const id = (n) => `${n}`.padStart(16, 'a');
      const row = (n, name) => call('ninjas_plan_upsert_row', { folder, rowKey, list: 'ind', create: true, row: { id: id(n), name, people: ['Test', 'Band'], note: 'Note' } }, 'revyst');
      await row(1, 'Bord');
      await row(2, 'Stol');
      await row(3, 'Lampe');
      await call('ninjas_plan_reorder', { folder, rowKey, list: 'ind', order: [id(2), id(1), id(3)] }, 'revyst');
      await call('ninjas_plan_copy_list', { folder, rowKey }, 'revyst');
      await call('ninjas_plan_delete_row', { folder, rowKey, list: 'ind', id: id(3) }, 'revyst');
      const figure = { color: 'blue', x: 200, y: 100, w: 60, h: 30, rot: 15, text: 'Test', itemIds: [id(1)] };
      await call('ninjas_plan_save_stage', { folder, rowKey, remove: [], set: [
        { ...figure, id: id(4), type: 'box' }, { ...figure, id: id(5), type: 'circle' }, { ...figure, id: id(6), type: 'text', h: 14 },
        { id: id(7), type: 'arrow', color: 'red', points: [100, 100, 150, 120] }, { id: id(8), type: 'pen', color: 'black', points: [90, 90, 95, 99, 120, 80] }] }, 'revyst');
      await call('ninjas_set_cue', { folder, rowKey, field: 'taeppe', value: 'Lukket' }, 'revyst');
      const act = scene.id.split('-')[0];
      const { vagter } = await call('ninjas_plan_save_vagt', { folder, vagt: { act, type: 'taeppe', name: 'Test', fromKey: rowKey, toKey: null } }, 'revyst');
      await call('ninjas_plan_save_vagt', { folder, vagt: { act, type: 'brand', name: 'Test', fromKey: null, toKey: null } }, 'revyst');
      if (vagter) await call('ninjas_plan_delete_vagt', { folder, id: vagter[0].id }, 'revyst');
    },
    async koordinator() {
      await call('lokaler_upload_file', { name: 'Blanket.pdf', contentBase64: pdf });
      await call('koord_logins_save', { title: 'Konti', accounts: [{ id: 'a1', title: 'Test', email: 'test', password: 'test', phone: '' }] });
      await call('koord_notes_upsert', { note: { column: 'tjekliste', kind: 'list', title: 'Liste', text: '',
        items: [{ id: 'aaaaaaaaaaaa', text: 'Punkt', done: false }], color: '' } });
      const { rev } = await call('koord_checklist_read');
      await call('koord_checklist_save', { rev, intro: 'Test:', items: [{ id: 'a1', title: 'Budget', text: 'Test' }] });
      // The Revyster tab, connected to a sign-up form.
      const { id } = await call('forms_save', { title: 'Tilmelding', status: 'open', visibility: 'boss', sections: [
        { id: 's1', title: 'Del', description: '', fields: [
          { id: 'navn', type: 'text', label: 'Fulde navn', required: true },
          { id: 'lave', type: 'checkboxes', label: 'Hvad vil du lave?', options: [{ value: 'Band', label: 'Band' }] },
          { id: 'tlf', type: 'text', label: 'Telefon' }] }] }, 'boss');
      await call('forms_submit', { formId: id, answers: { navn: 'Test Testesen', lave: ['Band'], tlf: '12345678' } }, 'revyst');
      const revyster = await call('koord_revyster_read', { folder });
      await call('koord_revyster_save', { folder, rev: revyster.rev,
        sections: [{ id: 'band', title: 'Band', source: 'band', options: ['Band'], boss: 'Bandboss',
          people: [{ id: 'a1', name: 'Anden Person', manual: true }] },
        { id: 'manuskript', title: 'Manuskript', source: 'forfattere', options: [], boss: 'Manusbosser',
          people: [{ id: 'a2', name: 'Test', text: "Test Testesen '24" }] }],
        connection: { formId: id, formTitle: 'Tilmelding', nameField: 'navn', areaField: 'lave' } });
      await call('koord_revyster_fields', { formId: id });
      // Only names and areas belong on the tab, the rest stays in Formularer.
      if (JSON.stringify(await call('koord_revyster_read', { folder })).includes('12345678')) {
        report('koord_revyster_read: sends more than names and areas from the sign-up form', 'saving as admin');
      }
      await call('koord_revyster_archive', { folder });
    },
    async program() {
      const { sha } = await call('programkladde_read', {}, 'revyst');
      await call('programkladde_save', { medvirkende: 'Test Testesen', ordliste: 'Ord', baseSha: sha }, 'revyst');
    },
    async ideer() {
      const { idea } = await call('ideer_save', { text: 'En idé\nmed to linjer', afsender: 'Test' }, 'revyst');
      await call('ideer_save', { id: idea?.id, rev: idea?.rev, text: 'En rettet idé', afsender: '' }, 'revyst');
      const extra = await call('ideer_save', { text: 'En idé, der slettes' }, 'revyst');
      await call('ideer_delete', { id: extra.idea?.id }, 'revyst');
      await call('ideer_read', {}, 'revyst');
    },
    async files() {
      // Teknikken, Lydfiler, Albums and Videoer share the upload code.
      const upload = async (tool, folderId, name) => {
        const bytes = 'x'.repeat(1000);
        const { uploadId } = await call(tool + '_upload_start', { folderId, name, uploadedBy: 'Test', size: bytes.length, durationSec: 61 });
        if (!uploadId) return;
        await call(tool + '_upload_chunk', { uploadId, offset: 0, contentBase64: base64(bytes) });
        await call(tool + '_upload_finish', { uploadId });
      };
      for (const tool of ['teknik', 'sangere']) {
        const made = await call(tool + '_create_folder', { parentId: null, name: 'Mappe' });
        await upload(tool, made.folder?.id, 'fil.txt');
      }
      for (const [tool, name] of [['albums', 'sang.mp3'], ['videoer', 'video.mp4']]) {
        const made = await call(tool + '_create', { archiveFolder: folder });
        await upload(tool, made.folder?.id, name);
      }
    },
  };
  const results = {};
  await Promise.all(Object.entries(areas).map(async ([name, fill]) => { results[name] = await fill(); }));
  // The saves above asked the worker for this.
  execFileSync('node', ['scripts/embed-scenes.js'], { cwd: dir, stdio: 'pipe' });
  return { saves, leadsheet: results.band };
}

// ── Opening the pages ────────────────────────────────────────

// Playwright isn't one of the repo's packages: it is big and only used here.
// `npx playwright install chromium` leaves it in npm's cache.
async function launchBrowser() {
  const cache = path.join(os.homedir(), '.npm/_npx');
  const candidates = ['playwright'];
  if (fs.existsSync(cache)) {
    for (const name of fs.readdirSync(cache)) candidates.push(path.join(cache, name, 'node_modules/playwright'));
  }
  // More than one version can be cached, each needing its own browser.
  for (const candidate of candidates) {
    try {
      const playwright = require(candidate);
      return { playwright, browser: await playwright.chromium.launch() };
    } catch (e) { /* try the next */ }
  }
  throw new Error('Playwright and its browser were not found. Run this once: npx playwright install chromium');
}

// What the page looks like right now. Runs in the browser, where site.js's
// SITE_PAGES and siteHasLevel() are globals (the leadsheet page has no
// site.js, and always shows something).
function inspectPage() {
  const root = document.documentElement;
  const main = document.querySelector('main');
  // The heading is in the HTML file, so it shows even when the script does nothing.
  const heading = main && main.querySelector('h1');
  const text = main ? main.innerText.trim().replace(heading ? heading.innerText.trim() : '', '').trim() : '';
  const page = typeof SITE_PAGES === 'undefined' ? null : SITE_PAGES.find((p) => p.href === siteCurrentPage());
  return {
    overflow: root.scrollWidth - root.clientWidth,
    allowed: !page || siteHasLevel(page.level),
    empty: text === '',
  };
}

// The name of the next tab that hasn't been open yet, or null when there are
// none left; with `click` it is also opened. Two calls, so that an error during
// the click is reported under the right tab. Second-level tabs come after the
// first level in the page, so taking the last one opens them before moving on.
function nextTab({ seen, click }) {
  const visible = [...document.querySelectorAll('.site-tabs .site-tab')].filter((b) => b.offsetParent && !b.disabled);
  const isSub = (b) => !!b.closest('.site-tabs-sub');
  const parent = visible.find((b) => !isSub(b) && b.classList.contains('active'));
  const nameOf = (b) => (isSub(b) && parent ? parent.textContent.trim() + ' > ' : '') + b.textContent.trim();
  const next = visible.filter((b) => !seen.includes(nameOf(b))).pop();
  if (!next) return null;
  const name = nameOf(next);
  if (click) next.click();
  return name;
}

async function checkPage(browser, server, job) {
  const context = await browser.newContext(job.device.options);
  if (job.level !== 'public') {
    await context.addInitScript((auth) => localStorage.setItem('matrevy-auth', JSON.stringify(auth)),
      { level: job.level, password: passwordFor(job.level) });
  }
  const page = await context.newPage();
  const where = `${job.level} ${job.device.name}`;
  const name = '/' + job.page.split('?')[0];
  let tab = '';
  const found = (text) => report(`${name}${tab ? ` (${tab})` : ''}: ${text}`, where);

  page.on('pageerror', (err) => found(`script error: ${err.message}`));
  page.on('console', (msg) => {
    // Failed requests are reported below, with more to go on.
    if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) found(`console error: ${msg.text().slice(0, 200)}`);
  });
  page.on('response', async (res) => {
    const url = new URL(res.url());
    if (url.origin !== server.url || (res.status() < 400 && url.pathname !== '/update-data.php')) return;
    if (res.status() === 404 && NOT_COPIED.test(url.pathname)) return;
    // Has no login card of its own: the server is what turns a satyr away.
    if (res.status() === 403 && name === '/leadsheet' && job.level === 'satyr') return;
    let what = url.pathname;
    try { what += ` ${JSON.parse(res.request().postData()).action}`; } catch (e) { /* not an API call */ }
    if (res.status() >= 400) found(`${what} answered ${res.status()}`);
    // A PHP error can arrive as 200 with a page of HTML.
    else if (/html/.test(res.headers()['content-type'] || '')) found(`${what} answered with HTML instead of JSON`);
  });

  const settle = async () => {
    // Quiet for half a second; a page that keeps asking is checked anyway.
    await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
    const now = await page.evaluate(inspectPage);
    if (now.overflow > 2) found(`the page scrolls sideways (${now.overflow}px)`);
    if (now.allowed && now.empty) found('there is nothing on the page but its heading');
  };
  let tabs = 0;
  try {
    await page.goto(`${server.url}/${job.page === 'index' ? '' : job.page}`, { timeout: 20000 });
    await settle();
    const seen = [];
    for (let next; seen.length < 40 && (next = await page.evaluate(nextTab, { seen, click: false })); tabs++) {
      tab = next;
      await page.evaluate(nextTab, { seen, click: true });
      seen.push(next);
      await wait(250);
      await settle();
    }
  } catch (err) {
    found(`could not be checked: ${err.message.split('\n')[0]}`);
  }
  await context.close();
  return tabs;
}

// ── Run ──────────────────────────────────────────────────────

async function main() {
  const allPages = fs.readdirSync(REPO).filter((f) => f.endsWith('.html') && f !== 'page-template.html')
    .map((f) => f.replace('.html', ''));
  const wanted = process.argv.slice(2);
  const unknown = wanted.filter((p) => !allPages.includes(p));
  if (unknown.length) throw new Error(`no such page: ${unknown.join(', ')}\nPages: ${allPages.join(', ')}`);

  const started = Date.now();
  // realpath: PHP's log names files by their real path, and a Mac's temp folder is a link.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'matrevy-check-')));
  let server = null;
  let browser = null;
  const cleanUp = () => {
    stopServer(server);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  process.once('SIGINT', () => { cleanUp(); process.exit(130); });
  try {
    const launched = await launchBrowser();
    browser = launched.browser;
    await buildCopy(dir);
    server = await startServer(dir);
    const { saves, leadsheet } = await fillWithContent(dir, server);

    const devices = [
      { name: 'desktop', options: { viewport: { width: 1280, height: 850 } } },
      { name: 'phone', options: launched.playwright.devices['iPhone SE'] },
    ];
    const jobs = [];
    for (const page of wanted.length ? wanted : allPages) {
      for (const level of LEVELS) {
        for (const device of devices) jobs.push({ page: page === 'leadsheet' ? leadsheet : page, level, device });
      }
    }
    const loads = jobs.length;
    let tabs = 0;
    await Promise.all(Array.from({ length: Math.min(8, os.cpus().length) }, async () => {
      for (let job; (job = jobs.shift());) {
        const opened = await checkPage(browser, server, job);
        tabs += opened;
      }
    }));

    for (const [line] of server.log.matchAll(/PHP (?:Warning|Notice|Deprecated|Fatal error|Parse error):.*/g)) {
      report(line.replaceAll(dir + '/', ''), 'server log');
    }
    for (const [text, places] of problems) console.log(`✗ ${text}\n    ${[...places].join(', ')}`);
    const seconds = Math.round((Date.now() - started) / 1000);
    console.log(`${problems.size ? `${problems.size} problem(s)` : 'No problems'}: ${loads} page loads, ${tabs} tabs, ${saves} saves, ${seconds} s`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    cleanUp();
  }
}

main().then(() => { process.exitCode = problems.size ? 1 : 0; }, (err) => {
  console.error('Could not run the check: ' + err.message);
  process.exitCode = 2;
});
