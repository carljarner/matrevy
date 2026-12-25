/* =========================================================
   Matematikrevyen – Shared site shell: nav + login
   Renders the header nav on every page from one central page
   registry, and handles the shared-password login (revyst/boss/admin).

   Access model (deliberate trade-off, see CLAUDE.md):
   - Reads are gated client-side only — the repo is public, so
     nothing here is secret; the gate is usability, not security.
   - Writes are genuinely validated server-side by
     server/update-data.php against the same stored password.
   ========================================================= */

'use strict';

// ── Configuration ────────────────────────────────────────────
// The site and the API are served by the same container on web-1, so the
// page always calls its own host (a test copy writes to its own data).
const SITE_API_ENDPOINT = '/update-data.php';
const SITE_AUTH_KEY = 'matrevy-auth';

// The one place a page is registered. `href` is the page file without
// `.html` (the URL is clean, see sitePageUrl()). level:
//   'public' — always visible
//   'satyr'/'revyst' — greyed-out in nav until that login (a logged-in
//     satyr doesn't see revyst pages at all, see siteNavItemVisibility)
//   'boss'/'admin' — omitted from nav entirely until that level or above
// `group` (optional) folds a page into a single nav tab shared with every
// other page carrying the same group key — see SITE_NAV_GROUP_LABELS and
// buildSiteNavLinks(). A future tool just adds another entry with the same
// group; no nav/CSS changes needed per tool. A group's members are always
// listed alphabetically (Danish collation), whatever their order here.
const SITE_PAGES = [
  { href: 'index',           label: 'Forside',     level: 'public' },
  { href: 'kalender',        label: 'Kalender',    level: 'public' },
  { href: 'arkiv',           label: 'Arkiv',       level: 'revyst' },
  { href: 'wiki',            label: 'Wiki',        level: 'revyst' },
  { href: 'manus',           label: 'Manus',       level: 'revyst' },
  { href: 'budget',          label: 'Budget',      level: 'satyr' },
  { href: 'forms',           label: 'Formularer',  level: 'revyst' },
  { href: 'faellesspisning', label: 'Fællesspisning', level: 'satyr' },
  { href: 'band',            label: 'Bandet',      level: 'revyst', group: 'redskaber' },
  { href: 'kostumetinder',   label: 'Kostumetinder', level: 'revyst', group: 'redskaber' },
  { href: 'ninjas',          label: 'Ninjas, Mics & Cues', level: 'revyst', group: 'redskaber' },
  { href: 'rekvisitten',     label: 'Rekvisitten', level: 'revyst', group: 'redskaber' },
  { href: 'lydfiler',        label: 'Lydfiler',    level: 'revyst', group: 'redskaber' },
  { href: 'program',         label: 'Program',     level: 'revyst', group: 'redskaber' },
  { href: 'stjerneark',      label: 'Stjerneark',  level: 'revyst', group: 'redskaber' },
  { href: 'teknikken',       label: 'Teknikken',   level: 'revyst', group: 'redskaber' },
  { href: 'schedule',        label: 'Øveplan',     level: 'revyst', group: 'redskaber' },
  { href: 'koordinator',     label: 'Koordinator', level: 'admin' },
];

// Tab label for each `group` key used above.
const SITE_NAV_GROUP_LABELS = { redskaber: 'Redskaber' };

const SITE_LEVEL_RANK = { public: 0, satyr: 1, revyst: 2, boss: 3, admin: 4 };

// ── Auth state ───────────────────────────────────────────────
// Over file:// the login endpoint is unreachable (CORS) and
// localStorage is a different origin, so the gate is bypassed
// entirely — preserves the schedule tool's offline use case.
// Writes still require the real password (import.js prompts).
function siteIsFileProtocol() {
  return location.protocol === 'file:';
}

function getSiteAuth() {
  if (siteIsFileProtocol()) return { level: 'admin', password: '' };
  try {
    const raw = localStorage.getItem(SITE_AUTH_KEY);
    if (!raw) return null;
    const auth = JSON.parse(raw);
    if (auth && (auth.level === 'satyr' || auth.level === 'revyst' || auth.level === 'boss' || auth.level === 'admin')) {
      // A boss/admin can view the site as a lower level (the header's
      // level switch). `level` is what the UI follows; `realLevel` is
      // what the password actually unlocks — writes always send it.
      const view = auth.viewLevel;
      const level = (SITE_LEVEL_RANK[view] >= SITE_LEVEL_RANK.revyst && SITE_LEVEL_RANK[view] <= SITE_LEVEL_RANK[auth.level])
        ? view : auth.level;
      return { level, realLevel: auth.level, password: auth.password };
    }
  } catch (e) { /* ignore */ }
  return null;
}

// Stores which level a boss/admin views the site as and reloads, like
// login/logout. A fresh login writes no viewLevel, so it starts at full.
function siteSetViewLevel(level) {
  const auth = getSiteAuth();
  if (!auth || siteIsFileProtocol()) return;
  const stored = { level: auth.realLevel, password: auth.password };
  if (level !== auth.realLevel) stored.viewLevel = level;
  try { localStorage.setItem(SITE_AUTH_KEY, JSON.stringify(stored)); } catch (e) { /* ignore */ }
  location.reload();
}

function siteHasLevel(required) {
  const auth = getSiteAuth();
  const have = auth ? SITE_LEVEL_RANK[auth.level] : 0;
  return have >= SITE_LEVEL_RANK[required];
}

function siteLogout() {
  try { localStorage.removeItem(SITE_AUTH_KEY); } catch (e) { /* ignore */ }
  location.reload();
}

// ── Header / nav rendering ───────────────────────────────────
// z-index ladder: header 100 → mobile menu overlay 150 → login/edit modals 200.
// The current page as a SITE_PAGES `href`. Accepts clean URLs (`/kalender`,
// `/`) as well as `.html` ones (file://, or a server without the rewrite).
function siteCurrentPage() {
  return location.pathname.split('/').pop().replace(/\.html$/, '') || 'index';
}

// A page's link. Apache (server/apache-site.conf) and server/dev-router.php
// map `/kalender` to kalender.html; over file:// there is no server, so the
// link names the file.
function sitePageUrl(page) {
  if (siteIsFileProtocol()) return page.href + '.html';
  return page.href === 'index' ? '/' : '/' + page.href;
}

// One page's nav visibility: 'link' (visitor can use it), 'locked'
// (shown greyed so visitors know it exists), or 'hidden' (omitted
// entirely) — see the level comment on SITE_PAGES above.
function siteNavItemVisibility(page) {
  if (siteHasLevel(page.level)) return 'link';
  // Greyed pages advertise what a login unlocks; a satyr is already
  // logged in and only gets its own pages.
  if (SITE_LEVEL_RANK[page.level] <= SITE_LEVEL_RANK.revyst && !getSiteAuth()) return 'locked';
  return 'hidden';
}

function siteNavLockedSpan(label) {
  const span = document.createElement('span');
  span.className = 'site-nav-locked';
  span.textContent = label;
  span.title = 'Log ind for at se denne side';
  return span;
}

// Fills `nav` with the page links and group tabs — shared by the
// desktop header nav (`mobile` false) and the mobile menu overlay
// (`mobile` true, renders a grouped tab as an accordion instead of a
// dropdown).
function buildSiteNavLinks(nav, opts) {
  const mobile = !!(opts && opts.mobile);
  const current = siteCurrentPage();
  const renderedGroups = new Set();
  for (const page of SITE_PAGES) {
    if (page.group) {
      if (renderedGroups.has(page.group)) continue;
      renderedGroups.add(page.group);
      renderNavGroup(nav, page.group, current, mobile);
      continue;
    }
    renderNavItem(nav, page, current);
  }
}

function renderNavItem(nav, page, current) {
  const visibility = siteNavItemVisibility(page);
  if (visibility === 'hidden') return;
  if (visibility === 'locked') {
    nav.appendChild(siteNavLockedSpan(page.label));
    return;
  }
  const a = document.createElement('a');
  a.href = sitePageUrl(page);
  a.textContent = page.label;
  if (page.href === current) a.className = 'active';
  nav.appendChild(a);
}

// Renders every SITE_PAGES entry sharing `groupKey` as one nav tab:
// nothing if none are visible to this visitor (mirrors a hidden
// boss/admin item), a plain locked span if visible-but-all-locked
// (mirrors a locked item), or an interactive dropdown/accordion once
// at least one sub-item is unlocked.
function renderNavGroup(nav, groupKey, current, mobile) {
  const items = SITE_PAGES.filter(p => p.group === groupKey)
    .sort((a, b) => a.label.localeCompare(b.label, 'da'));
  const visible = items.filter(p => siteNavItemVisibility(p) !== 'hidden');
  if (visible.length === 0) return;

  const label = SITE_NAV_GROUP_LABELS[groupKey] || groupKey;
  const hasUnlocked = visible.some(p => siteNavItemVisibility(p) === 'link');
  if (!hasUnlocked) {
    nav.appendChild(siteNavLockedSpan(label));
    return;
  }

  const isCurrent = items.some(p => p.href === current);
  if (mobile) renderMobileNavGroup(nav, label, visible, current, isCurrent);
  else renderDesktopNavGroup(nav, label, visible, current, isCurrent);
}

function renderDesktopNavGroup(nav, label, visible, current, isCurrent) {
  const wrap = document.createElement('div');
  wrap.className = 'site-nav-group';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'site-nav-group-btn' + (isCurrent ? ' active' : '');
  btn.textContent = label + ' ▾';
  btn.setAttribute('aria-expanded', 'false');
  wrap.appendChild(btn);

  const dropdown = document.createElement('div');
  dropdown.className = 'site-field-pop site-nav-dropdown';
  dropdown.hidden = true;
  for (const page of visible) {
    if (siteNavItemVisibility(page) === 'locked') {
      dropdown.appendChild(siteNavLockedSpan(page.label));
      continue;
    }
    const a = document.createElement('a');
    a.className = 'site-list-row' + (page.href === current ? ' site-list-selected' : '');
    a.href = sitePageUrl(page);
    a.textContent = page.label;
    dropdown.appendChild(a);
  }
  wrap.appendChild(dropdown);
  nav.appendChild(wrap);
  siteWireHeaderDropdown(wrap, btn, dropdown);
}

// Self-contained open/close/outside-click/Escape handling for a header
// dropdown (Redskaber, the level switch) — this page may not have loaded
// site-utils.js (schedule.html doesn't), so it can't reuse that file's
// shared popup helpers.
function siteWireHeaderDropdown(wrap, btn, dropdown) {
  let onDocClick = null;
  let onKeydown = null;
  function closeDropdown() {
    dropdown.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    if (onDocClick) document.removeEventListener('click', onDocClick);
    if (onKeydown) document.removeEventListener('keydown', onKeydown);
    onDocClick = null;
    onKeydown = null;
  }
  btn.addEventListener('click', () => {
    if (!dropdown.hidden) { closeDropdown(); return; }
    dropdown.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    onDocClick = (e) => { if (!wrap.contains(e.target)) closeDropdown(); };
    onKeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeDropdown(); btn.focus(); } };
    // Deferred so this opening click doesn't also trigger onDocClick.
    setTimeout(() => document.addEventListener('click', onDocClick), 0);
    document.addEventListener('keydown', onKeydown);
  });
}

function renderMobileNavGroup(nav, label, visible, current, isCurrent) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'site-menu-nav-group-btn' + (isCurrent ? ' active' : '');
  btn.setAttribute('aria-expanded', isCurrent ? 'true' : 'false');
  nav.appendChild(btn);

  const sub = document.createElement('div');
  sub.className = 'site-menu-nav-sub';
  sub.hidden = !isCurrent;
  for (const page of visible) {
    if (siteNavItemVisibility(page) === 'locked') {
      sub.appendChild(siteNavLockedSpan(page.label));
      continue;
    }
    const a = document.createElement('a');
    a.href = sitePageUrl(page);
    a.textContent = page.label;
    if (page.href === current) a.className = 'active';
    sub.appendChild(a);
  }
  nav.appendChild(sub);

  function setChevron() { btn.textContent = (sub.hidden ? '▸ ' : '▾ ') + label; }
  setChevron();
  btn.addEventListener('click', () => {
    sub.hidden = !sub.hidden;
    btn.setAttribute('aria-expanded', sub.hidden ? 'false' : 'true');
    setChevron();
  });
}

// Returns a configured login/logout button, or null over file://
// (no login UI offline). Both actions end in a page reload, so the
// mobile menu never needs to close around them.
function buildAuthButton() {
  if (siteIsFileProtocol()) return null;
  const btn = document.createElement('button');
  btn.className = 'site-login-btn';
  const auth = getSiteAuth();
  if (auth) {
    btn.textContent = `Log ud (${auth.realLevel})`;
    btn.addEventListener('click', siteLogout);
  } else {
    btn.textContent = 'Log ind';
    btn.addEventListener('click', () => openLoginModal());
  }
  return btn;
}

const SITE_LEVEL_LABELS = { revyst: 'Revyst', boss: 'Boss', admin: 'Admin' };

// Lets a boss/admin view the site as a lower level without logging out
// (boss: Revyst/Boss, admin: all three). UI only — writes still send the
// real password, so revyst-level actions keep working at any view.
// Stays in the header next to the hamburger when the header collapses.
function buildViewLevelSwitch() {
  if (siteIsFileProtocol()) return null;
  const auth = getSiteAuth();
  if (!auth || auth.realLevel === 'satyr' || auth.realLevel === 'revyst') return null;

  const wrap = document.createElement('div');
  wrap.className = 'site-view-switch';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'site-login-btn site-view-switch-btn';
  btn.textContent = SITE_LEVEL_LABELS[auth.level] + ' ▾';
  btn.title = 'Se siden som et andet niveau';
  btn.setAttribute('aria-expanded', 'false');
  wrap.appendChild(btn);

  const dropdown = document.createElement('div');
  dropdown.className = 'site-field-pop site-nav-dropdown';
  dropdown.hidden = true;
  for (const level of ['revyst', 'boss', 'admin']) {
    if (SITE_LEVEL_RANK[level] > SITE_LEVEL_RANK[auth.realLevel]) continue;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'site-list-row' + (level === auth.level ? ' site-list-selected' : '');
    row.textContent = SITE_LEVEL_LABELS[level];
    row.addEventListener('click', () => {
      if (level === auth.level) { dropdown.hidden = true; return; }
      siteSetViewLevel(level);
    });
    dropdown.appendChild(row);
  }
  wrap.appendChild(dropdown);
  siteWireHeaderDropdown(wrap, btn, dropdown);
  return wrap;
}

function renderSiteHeader() {
  const header = document.querySelector('.site-header');
  if (!header) return;
  header.textContent = '';

  const title = document.createElement('div');
  title.className = 'site-title';
  title.textContent = 'Matematikrevyen';
  header.appendChild(title);

  const nav = document.createElement('nav');
  nav.className = 'site-nav';
  buildSiteNavLinks(nav, { mobile: false });
  header.appendChild(nav);

  const viewSwitch = buildViewLevelSwitch();
  if (viewSwitch) header.appendChild(viewSwitch);

  const authBtn = buildAuthButton();
  if (authBtn) {
    const authBox = document.createElement('div');
    authBox.className = 'site-auth';
    authBox.appendChild(authBtn);
    header.appendChild(authBox);
  }

  // Hamburger — hidden on desktop via CSS, opens the mobile menu.
  const menuBtn = document.createElement('button');
  menuBtn.type = 'button';
  menuBtn.className = 'site-menu-btn';
  menuBtn.setAttribute('aria-label', 'Menu');
  menuBtn.setAttribute('aria-expanded', 'false');
  for (let i = 0; i < 3; i++) {
    const bar = document.createElement('span');
    bar.className = 'site-menu-bar';
    menuBtn.appendChild(bar);
  }
  menuBtn.addEventListener('click', () => openSiteMenu(menuBtn));
  header.appendChild(menuBtn);

  siteUpdateHeaderFit();
}

// Switches the header between inline nav and hamburger based on
// whether the nav+login actually fit — not a fixed viewport
// breakpoint, since SITE_PAGES can grow past what a wide-but-not-huge
// window can fit well before the ≤719px mobile breakpoint kicks in.
function siteUpdateHeaderFit() {
  const header = document.querySelector('.site-header');
  if (!header) return;
  // Un-collapse first so the measurement reflects the full inline
  // nav+login, not whatever the last measurement decided.
  header.classList.remove('site-header-collapsed');
  const overflowing = header.scrollWidth > header.clientWidth + 1;
  header.classList.toggle('site-header-collapsed', overflowing);
}

let siteHeaderFitRaf = null;
window.addEventListener('resize', () => {
  if (siteHeaderFitRaf) cancelAnimationFrame(siteHeaderFitRaf);
  siteHeaderFitRaf = requestAnimationFrame(() => {
    siteHeaderFitRaf = null;
    siteUpdateHeaderFit();
  });
});
if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(siteUpdateHeaderFit);
}

// ── Mobile menu overlay ──────────────────────────────────────
function openSiteMenu(menuBtn) {
  if (document.getElementById('site-menu-overlay')) return;

  const overlay = document.createElement('div');
  overlay.className = 'site-menu-overlay';
  overlay.id = 'site-menu-overlay';

  const top = document.createElement('div');
  top.className = 'site-menu-top';
  const title = document.createElement('div');
  title.className = 'site-title';
  title.textContent = 'Matematikrevyen';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'site-menu-close';
  closeBtn.textContent = '✕';
  closeBtn.setAttribute('aria-label', 'Luk menu');
  top.appendChild(title);
  top.appendChild(closeBtn);
  overlay.appendChild(top);

  const nav = document.createElement('nav');
  nav.className = 'site-menu-nav';
  buildSiteNavLinks(nav, { mobile: true });
  overlay.appendChild(nav);

  const authBtn = buildAuthButton();
  if (authBtn) {
    const authBox = document.createElement('div');
    authBox.className = 'site-menu-auth';
    authBox.appendChild(authBtn);
    overlay.appendChild(authBox);
  }

  document.body.appendChild(overlay);
  document.body.classList.add('site-menu-open');
  if (menuBtn) menuBtn.setAttribute('aria-expanded', 'true');

  function close() {
    document.removeEventListener('keydown', onKeydown);
    document.body.classList.remove('site-menu-open');
    overlay.remove();
    if (menuBtn) {
      menuBtn.setAttribute('aria-expanded', 'false');
      menuBtn.focus();
    }
  }
  function onKeydown(e) {
    // Leave Escape to the login modal while it's stacked on top.
    if (e.key === 'Escape' && !document.getElementById('login-overlay')) close();
  }
  document.addEventListener('keydown', onKeydown);
  closeBtn.addEventListener('click', close);
  // Close when a nav link is tapped — covers the current page's
  // link, where no navigation (and thus no fresh header) happens.
  nav.addEventListener('click', (e) => {
    if (e.target.closest('a')) close();
  });
  // "Log ind" opens the login modal on top of the menu (z-index 200
  // > 150); cancel returns to the menu, success reloads the page.

  closeBtn.focus();
}

// The server's answer after too many different wrong passwords from one
// network (update-data.php, login_guess_wait).
function siteTooManyGuessesText(res) {
  const minutes = Math.ceil((Number(res.headers.get('Retry-After')) || 600) / 60);
  return `Der er prøvet for mange forkerte adgangskoder fra dit netværk. Prøv igen om ${minutes} ${minutes === 1 ? 'minut' : 'minutter'}.`;
}

// The server's answer when one of the private data files is there but can't
// be read (update-data.php, json_store_decode). It refuses to save over it,
// so trying again never helps, which is what the pages' own text says.
const SITE_STORAGE_DAMAGED_TEXT = 'En af sidens datafiler kan ikke læses. Den bliver ikke overskrevet. Sig det til Carl.';

// ── Login modal ──────────────────────────────────────────────
// `message` (optional) is shown as the error line when the modal opens,
// e.g. after siteRecheckLogin() found the stored password no longer works.
function openLoginModal(message) {
  if (document.getElementById('login-overlay')) return;

  const overlay = document.createElement('div');
  overlay.className = 'login-overlay';
  overlay.id = 'login-overlay';

  const modal = document.createElement('div');
  modal.className = 'login-modal site-modal';

  function close() { document.removeEventListener('keydown', onKeydown); overlay.remove(); }
  function onKeydown(e) { if (e.key === 'Escape') close(); }
  document.addEventListener('keydown', onKeydown);

  const closeX = document.createElement('button');
  closeX.type = 'button';
  closeX.className = 'site-modal-close';
  closeX.textContent = '✕';
  closeX.setAttribute('aria-label', 'Luk');
  closeX.addEventListener('click', close);
  modal.appendChild(closeX);

  const heading = document.createElement('h2');
  heading.textContent = 'Log ind';
  modal.appendChild(heading);

  const input = document.createElement('input');
  input.type = 'password';
  input.id = 'login-password';
  input.autocomplete = 'current-password';
  modal.appendChild(input);

  const error = document.createElement('div');
  error.className = 'login-error';
  if (typeof message === 'string') error.textContent = message;
  modal.appendChild(error);

  const actions = document.createElement('div');
  actions.className = 'login-actions login-actions-end';
  const submit = document.createElement('button');
  submit.className = 'site-btn-primary';
  submit.textContent = 'Log ind';
  actions.appendChild(submit);
  modal.appendChild(actions);

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  // Same mousedown-must-also-be-on-the-backdrop guard as
  // siteOpenModalWithClose — a resize-drag release over the backdrop
  // shouldn't count as a genuine backdrop click.
  let backdropMousedown = false;
  overlay.addEventListener('mousedown', (e) => { backdropMousedown = e.target === overlay; });
  overlay.addEventListener('click', (e) => { if (e.target === overlay && backdropMousedown) close(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit.click(); });

  submit.addEventListener('click', async () => {
    const password = input.value.trim();
    if (!password) return;
    submit.disabled = true;
    error.textContent = '';
    try {
      const res = await fetch(SITE_API_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'login', password }),
      });
      if (res.status === 401) {
        error.textContent = 'Forkert adgangskode. Prøv igen.';
        return;
      }
      if (res.status === 429) {
        error.textContent = siteTooManyGuessesText(res);
        return;
      }
      if (!res.ok) {
        error.textContent = 'Serverfejl. Prøv igen senere.';
        return;
      }
      const data = await res.json();
      if (!data || !['satyr', 'revyst', 'boss', 'admin'].includes(data.level)) {
        error.textContent = 'Uventet svar fra serveren.';
        return;
      }
      try {
        localStorage.setItem(SITE_AUTH_KEY, JSON.stringify({ level: data.level, password }));
        sessionStorage.setItem(SITE_AUTH_CHECKED_KEY, data.level); // just checked
      } catch (e) { /* ignore */ }
      location.reload();
    } catch (e) {
      error.textContent = 'Kunne ikke kontakte serveren. Tjek din internetforbindelse.';
    } finally {
      submit.disabled = false;
    }
  });

  input.focus();
}

// ── Nav prefetch ─────────────────────────────────────────────
// Hints the browser to fetch every other reachable page's HTML at
// idle priority, so a later nav click is a cache hit instead of a
// fresh request. Skipped over file:// (nothing to prefetch from).
// Only the page's HTML is hinted — hovering a link loads the rest
// (see "Nav hover preload" below).
function injectSitePrefetchLinks() {
  if (siteIsFileProtocol()) return;
  const current = siteCurrentPage();
  for (const page of SITE_PAGES) {
    if (page.href === current || !siteHasLevel(page.level)) continue;
    const link = document.createElement('link');
    link.rel = 'prefetch';
    link.href = sitePageUrl(page);
    document.head.appendChild(link);
  }
}

// ── Nav hover preload ────────────────────────────────────────
// Starts loading a nav link's page as soon as the visitor hovers,
// touches or focuses it, so the click itself is near-instant.
// Chromium: a Speculation Rules `prerender` with `moderate`
// eagerness (~200 ms hover or pointerdown) renders the whole page
// in the background. Document rules also match links created later
// (Redskaber dropdown, mobile menu). A page that isn't clicked is
// thrown out after a save or SITE_PRERENDER_KEEP_MS, so a click never
// shows data from before the save. Other browsers (Safari,
// Firefox): fetch the page's HTML plus its scripts/stylesheets into
// the HTTP cache, so the real navigation only revalidates (304s).
const SITE_NAV_LINK_SELECTOR = '.site-nav a[href], .site-menu-nav a[href]';
const SITE_PRERENDER_KEEP_MS = 30 * 1000;
let siteDropPrerendered = () => {}; // set below, only where the browser prerenders

function setupSiteNavPreload() {
  if (siteIsFileProtocol()) return;
  if (HTMLScriptElement.supports && HTMLScriptElement.supports('speculationrules')) {
    const addRules = () => {
      const rules = document.createElement('script');
      rules.type = 'speculationrules';
      rules.textContent = JSON.stringify({
        prerender: [{
          where: { selector_matches: SITE_NAV_LINK_SELECTOR },
          eagerness: 'moderate',
        }],
      });
      document.head.appendChild(rules);
      return rules;
    };
    // Chrome keeps a prerendered page until it's clicked, with the data from
    // when the link was hovered. Taking the rules away for a moment throws it
    // out: after one of this tab's saves, and when it has waited too long.
    let rules = addRules();
    siteDropPrerendered = () => {
      if (!rules) return;
      rules.remove();
      rules = null;
      setTimeout(() => { rules = addRules(); }, 100);
    };
    let dropTimer = null;
    const onIntent = (e) => {
      const a = e.target instanceof Element ? e.target.closest(SITE_NAV_LINK_SELECTOR) : null;
      if (!a) return;
      clearTimeout(dropTimer);
      dropTimer = setTimeout(siteDropPrerendered, SITE_PRERENDER_KEEP_MS);
    };
    document.addEventListener('pointerover', onIntent);
    document.addEventListener('focusin', onIntent);
    return;
  }

  const warmed = new Set([location.href.split('#')[0]]);
  const warm = (url) => {
    if (warmed.has(url)) return null;
    warmed.add(url);
    return fetch(url, { credentials: 'same-origin' }).catch(() => null);
  };
  const onIntent = (e) => {
    const a = e.target instanceof Element ? e.target.closest(SITE_NAV_LINK_SELECTOR) : null;
    if (!a || a.origin !== location.origin) return;
    const pageUrl = a.href.split('#')[0];
    const req = warm(pageUrl);
    if (!req) return;
    req.then(res => (res && res.ok ? res.text() : null)).then(html => {
      if (!html) return;
      // Detached document: parsed only to read URLs, never executed.
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const refs = doc.querySelectorAll('script[src], link[rel="stylesheet"][href]');
      for (const el of refs) {
        const url = new URL(el.getAttribute('src') || el.getAttribute('href'), pageUrl);
        if (url.origin === location.origin) warm(url.href);
      }
    }).catch(() => {});
  };
  // Assets this page already loaded are in the cache — don't refetch.
  for (const el of document.querySelectorAll('script[src], link[rel="stylesheet"][href]')) {
    warmed.add(el.src || el.href);
  }
  document.addEventListener('pointerover', onIntent);
  document.addEventListener('touchstart', onIntent, { passive: true });
  document.addEventListener('focusin', onIntent);
}

// ── Page-level gate ──────────────────────────────────────────
// Hides the page's <main> and shows a login prompt instead when
// the visitor's level is insufficient. Cosmetic only (the data is
// in the public repo anyway) — writes are validated server-side.
function applyPageGate() {
  const current = siteCurrentPage();
  const page = SITE_PAGES.find(p => p.href === current);
  if (!page || siteHasLevel(page.level)) return;

  const main = document.querySelector('main');
  if (main) main.style.display = 'none';

  const gate = document.createElement('main');
  gate.className = 'page-content';
  const card = document.createElement('section');
  card.className = 'card site-gate-card';
  const h = document.createElement('h2');
  h.textContent = 'Log ind for at se denne side';
  const actions = document.createElement('div');
  actions.className = 'site-gate-actions';
  const btn = document.createElement('button');
  btn.className = 'site-login-btn site-gate-login';
  btn.textContent = 'Log ind';
  btn.addEventListener('click', () => openLoginModal());
  actions.appendChild(btn);
  card.appendChild(h);
  card.appendChild(actions);
  gate.appendChild(card);

  const footer = document.querySelector('.site-footer');
  if (footer) document.body.insertBefore(gate, footer);
  else document.body.appendChild(gate);
}

// ── Stale-page banner ────────────────────────────────────────
// A tab left open for hours shows old data (and runs old code after a
// deploy). When the tab becomes visible again, and every 15 minutes while
// it's visible, the page HEADs the files it was built from and compares
// their Last-Modified with what it saw at load:
// - every `js/<name>-data.js` this page loads (the generated embeds —
//   embed-scenes.js only rewrites one whose content changed), except the
//   hand-written manus-data.js; skipped on a page whose <body> has
//   data-stale-watch="code" (Øveplan, which deliberately keeps its scenes);
// - js/site.js, whose Last-Modified changes on every deploy.
// Only a real change shows the bottom banner, with a "Genindlæs" button —
// a reload still goes through each page's beforeunload guard, so unsaved
// work is never lost silently. The tab's own saves regenerate the embeds
// too, so a change landing shortly after this tab wrote to the API is taken
// as its own and silently accepted (the server's clock is estimated from the
// HEAD responses' Date header). Skipped over file://.
const SITE_STALE_CHECK_MS = 15 * 60 * 1000;
const SITE_STALE_MIN_GAP_MS = 60 * 1000;
// An embed is regenerated a few seconds after a save (longer while a PDF
// build runs), so a change this soon after one of this tab's writes is ours.
const SITE_OWN_WRITE_WINDOW_MS = 2 * 60 * 1000;
const SITE_CODE_PATH = 'js/site.js';

const siteUnsavedChecks = [];
// Pages with drafts register a () => boolean so the banner can say
// "gem først" (the reload itself is guarded by beforeunload either way).
function siteRegisterUnsavedCheck(fn) {
  siteUnsavedChecks.push(fn);
}

let siteStaleBaseline = null; // Map path -> Last-Modified (ms), as of load / last dismiss
let siteStaleLatest = new Map();
let siteStaleLastCheck = 0;
let siteStaleChecking = false;
let siteStaleShown = null; // 'code' | 'data' | null
const siteOwnWrites = []; // client time (ms) of this tab's API write responses
let siteServerOffsetMs = 0; // server clock − client clock

// Every API call goes through fetch(), so one wrapper notes this tab's
// writes without touching each page's own helper. Read-only actions are
// skipped (they don't change any file). It also explains a 429: too many
// wrong passwords from this network make the server refuse everyone on it
// for a while, also those logged in, and the pages' own helpers would only
// say "serverfejl". The login modal shows it itself. A damaged data file
// gets its own message for the same reason.
const siteNativeFetch = window.fetch.bind(window);
window.fetch = function (input, init) {
  const promise = siteNativeFetch(input, init);
  try {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url === SITE_API_ENDPOINT && !/"action":"login"/.test((init && init.body) || '')) {
      promise.then((res) => {
        if (typeof siteShowToast !== 'function') return;
        if (res.status === 429) siteShowToast(siteTooManyGuessesText(res));
        if (res.status === 500) {
          res.clone().json().then((data) => {
            if (data && data.error === 'storage_damaged') siteShowToast(SITE_STORAGE_DAMAGED_TEXT);
          }, () => {});
        }
      }, () => {});
    }
    if (init && init.method === 'POST' && url === SITE_API_ENDPOINT && !siteIsReadOnlyApiBody(init.body)) {
      promise.then(() => {
        siteOwnWrites.push(Date.now());
        if (siteOwnWrites.length > 50) siteOwnWrites.shift();
        siteDropPrerendered();
      }, () => {});
    }
  } catch (e) { /* never break a request over bookkeeping */ }
  return promise;
};

// Conservative on purpose: anything not clearly a read counts as a write
// (a missed write would make this tab's own save look like someone else's).
const SITE_READ_ONLY_ACTION_RE = /^(login|forms_list_open|budget_active_categories)$|_read$|_list$|_get$|_file$|_receipt$|_info$/;
function siteIsReadOnlyApiBody(body) {
  try {
    return SITE_READ_ONLY_ACTION_RE.test(JSON.parse(body).action || '');
  } catch (e) {
    return false;
  }
}

function siteIsOwnChange(lastModifiedMs) {
  return siteOwnWrites.some((t) => {
    const serverT = t + siteServerOffsetMs;
    return lastModifiedMs >= serverT - 10 * 1000 && lastModifiedMs <= serverT + SITE_OWN_WRITE_WINDOW_MS;
  });
}

function siteStaleWatchedPaths() {
  const paths = [SITE_CODE_PATH];
  if (document.body.dataset.staleWatch === 'code') return paths;
  document.querySelectorAll('script[src]').forEach((script) => {
    const m = script.getAttribute('src').match(/^(?:\.\/)?(js\/([a-z]+)-data\.js)(?:\?.*)?$/);
    if (m && m[2] !== 'manus' && !paths.includes(m[1])) paths.push(m[1]);
  });
  return paths;
}

async function siteHeadLastModified(path) {
  try {
    const res = await siteNativeFetch(path, { method: 'HEAD', cache: 'no-store' });
    if (!res.ok) return null;
    const serverDate = Date.parse(res.headers.get('Date') || '');
    if (!isNaN(serverDate)) siteServerOffsetMs = serverDate - Date.now();
    const lm = Date.parse(res.headers.get('Last-Modified') || '');
    return isNaN(lm) ? null : lm;
  } catch (e) {
    return null;
  }
}

async function siteStaleCheck() {
  if (siteStaleChecking) return;
  siteStaleChecking = true;
  siteStaleLastCheck = Date.now();
  try {
    const paths = siteStaleWatchedPaths();
    const results = await Promise.all(paths.map(siteHeadLastModified));
    const first = !siteStaleBaseline;
    if (first) siteStaleBaseline = new Map();
    let code = false;
    let data = false;
    paths.forEach((path, i) => {
      const lm = results[i];
      if (lm === null) return;
      siteStaleLatest.set(path, lm);
      const base = siteStaleBaseline.get(path);
      if (base === undefined) { siteStaleBaseline.set(path, lm); return; }
      if (lm === base) return;
      if (path === SITE_CODE_PATH) code = true;
      else if (siteIsOwnChange(lm)) siteStaleBaseline.set(path, lm);
      else data = true;
    });
    if (!first && (code || data)) siteShowStaleBanner(code ? 'code' : 'data');
  } finally {
    siteStaleChecking = false;
  }
}

function siteShowStaleBanner(kind) {
  if (siteStaleShown === 'code' || siteStaleShown === kind) return;
  siteStaleShown = kind;
  let banner = document.querySelector('.site-stale-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.className = 'site-stale-banner';
    banner.setAttribute('role', 'status');
    document.body.appendChild(banner);
  }
  banner.textContent = '';
  const unsaved = siteUnsavedChecks.some((fn) => { try { return fn(); } catch (e) { return false; } });
  const text = document.createElement('span');
  text.className = 'site-stale-text';
  text.textContent = (kind === 'code'
    ? 'Siden er blevet opdateret. Genindlæs for at få den nyeste version.'
    : 'Der er kommet nye ændringer. Genindlæs siden for at se dem.')
    + (unsaved ? ' Gem dine ændringer først.' : '');
  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'btn-small site-stale-reload';
  reloadBtn.textContent = 'Genindlæs';
  reloadBtn.addEventListener('click', () => location.reload());
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'site-stale-close';
  closeBtn.textContent = '✕';
  closeBtn.title = 'Luk';
  closeBtn.setAttribute('aria-label', 'Luk');
  closeBtn.addEventListener('click', () => {
    // Dismissed: shown again only for a newer change.
    siteStaleLatest.forEach((lm, path) => siteStaleBaseline.set(path, lm));
    siteStaleShown = null;
    banner.remove();
  });
  banner.append(text, reloadBtn, closeBtn);
}

function setupSiteStaleCheck() {
  if (siteIsFileProtocol()) return;
  siteStaleCheck();
  setInterval(() => {
    if (document.visibilityState === 'visible' && Date.now() - siteStaleLastCheck >= SITE_STALE_CHECK_MS) siteStaleCheck();
  }, SITE_STALE_MIN_GAP_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - siteStaleLastCheck >= SITE_STALE_MIN_GAP_MS) siteStaleCheck();
  });
}

// ── Login re-check ───────────────────────────────────────────
// A stored login is otherwise never re-validated, so after an admin changes
// a password on Koordinator ("Adgangskoder") the old one would keep showing
// its pages while every write fails. Once per browser session the stored
// password is sent to `login` again: a definite 401 logs out and asks to
// log in again; a different level (the password now belongs to another
// level) is stored and reloaded. Network errors, 5xx and non-JSON replies
// change nothing and are retried on the next load.
const SITE_AUTH_CHECKED_KEY = 'matrevy-auth-checked';
const SITE_AUTH_CHANGED_KEY = 'matrevy-auth-changed';

async function siteRecheckLogin() {
  if (siteIsFileProtocol()) return;
  const auth = getSiteAuth();
  if (!auth || !auth.password) return;
  try {
    if (sessionStorage.getItem(SITE_AUTH_CHECKED_KEY) === auth.realLevel) return;
  } catch (e) { return; }
  let res;
  let data = null;
  try {
    res = await fetch(SITE_API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'login', password: auth.password }),
    });
    data = await res.json();
  } catch (e) { return; }
  if (res.status === 401 && data && data.error === 'invalid_password') {
    try {
      localStorage.removeItem(SITE_AUTH_KEY);
      sessionStorage.removeItem('matrevy-manus-pin');
      sessionStorage.setItem(SITE_AUTH_CHANGED_KEY, '1');
    } catch (e) { return; }
    location.reload();
    return;
  }
  if (!res.ok || !data || data.ok !== true || !SITE_LEVEL_RANK[data.level]) return;
  if (data.level !== auth.realLevel) {
    try {
      localStorage.setItem(SITE_AUTH_KEY, JSON.stringify({ level: data.level, password: auth.password }));
    } catch (e) { return; }
    location.reload();
    return;
  }
  try { sessionStorage.setItem(SITE_AUTH_CHECKED_KEY, auth.realLevel); } catch (e) { /* ignore */ }
}

// After the re-check logged someone out: say why, with the login open.
function siteShowLoginChangedNotice() {
  let changed = false;
  try {
    changed = sessionStorage.getItem(SITE_AUTH_CHANGED_KEY) === '1';
    if (changed) sessionStorage.removeItem(SITE_AUTH_CHANGED_KEY);
  } catch (e) { /* ignore */ }
  if (changed) openLoginModal('Adgangskoden er blevet ændret. Log ind igen.');
}

// ── Init ─────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  renderSiteHeader();
  applyPageGate();
  siteShowLoginChangedNotice();
  siteRecheckLogin();
  injectSitePrefetchLinks();
  setupSiteNavPreload();
  setupSiteStaleCheck();
});
