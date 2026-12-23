/* =========================================================
   Matematikrevyen – Fællesspisning (faellesspisning.html)

   Communal-meal rehearsal-day sign-up sheet, replacing a manually
   maintained Google Sheet: one row per person, one column per rehearsal/
   performance day (read live from CALENDAR_DATA's "ove"/"forestilling"
   events), a checkbox marks "eating that day," plus a summary of
   headcount + food preferences per day.

   Attendance default per row (`row.attendanceMode`, stamped at creation
   from the sheet's own setting): 'out' (the default, and every row from
   before the setting) — a day is checked from the row's own createdAt
   date onward (everyone auto-signed-up from the day they fill out the
   form) and unchecked before it; 'in' — every day starts unchecked.
   `row.dayOverrides` ({dayId: bool}) stores only explicit deviations from
   that default — see faellesDayDefault/faellesIsDayChecked below.

   Same privacy posture as Budget/Forms: names and food preferences never
   touch the public repo / embed pipeline, only the private store on web-1
   (FAELLESSPISNING_DATA_DIR), via authenticated actions on
   SITE_API_ENDPOINT (site.js).

   One audience for the grid itself (any revyst+ visitor can add/edit/
   delete any row — a fully open shared spreadsheet, no per-row
   ownership). Boss/admin additionally get:
   - a "+" after the last date column to add a Fællesspisning-only day
     column directly (stored on this page's own private document, via
     `faelles_add_day` — never the public `calendar` resource, so it does
     NOT create a Kalender event).
   - the "Boss Box" card above the sheet: "Forbind til formular" (connect
     the sheet to a Formularer form — which field answers Navn, which
     answers Madforbehold — after which every response, existing and
     future, is synced into the grid automatically) and the opt-in/opt-out
     setting for rows added from then on.

   Only two columns exist beyond the day columns — Navn and Madforbehold,
   fixed, not boss-configurable (there used to be an extra-field editor
   here; removed, this sheet doesn't need more than the two).

   Unlike the now-removed "Ark" page's whole-document-replace save, grid
   edits here are row-granular and commit immediately (on blur/change) —
   many revyster can toggle different rows/days concurrently without a
   batched draft clobbering each other.

   Rendering rule (as elsewhere): createElement/textContent only, never
   innerHTML.
   ========================================================= */

'use strict';

// ── Small DOM helper (mirrors budget.js's/forms.js's el()) ──
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// First-level (inline, not-in-an-overlay) button — CLAUDE.md's ".btn-small"
// tier, not the square ".site-btn-*" system (that's reserved for buttons
// actually inside a modal, see faellesPillBtn below).
function faellesBtn(label, extraClass) {
  const btn = el('button', 'btn-small' + (extraClass ? ' ' + extraClass : ''), label);
  btn.type = 'button';
  return btn;
}

// Second-level button, for buttons inside a modal overlay only.
function faellesPillBtn(label, variant) {
  const btn = el('button', variant || 'site-btn-warm', label);
  btn.type = 'button';
  return btn;
}

// "+" icon button (add a row, add a date column) — the site-wide
// .site-icon-btn site-add-plus look (style.css), same as Manus' "add QR-kode"
// affordance, rather than a labeled .btn-small pill.
function faellesAddPlusBtn(title) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'site-icon-btn site-add-plus';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.textContent = '+';
  return btn;
}

// ── Hover tooltip (truncated Madforbehold text, a day column's full
// event title) ────────────────────────────────────────────────
// Mirrors forms.js's formsShowResponseTooltip/formsHideResponseTooltip
// (that file isn't loaded on this page, per the per-feature duplication
// convention documented in CLAUDE.md): a fixed-position dark box.
let faellesFieldTooltipEl = null;
function faellesShowFieldTooltip(anchor, text) {
  faellesHideFieldTooltip();
  const tip = el('div', 'faelles-field-tooltip', text);
  document.body.appendChild(tip);
  const anchorRect = anchor.getBoundingClientRect();
  const tipRect = tip.getBoundingClientRect();
  let top = anchorRect.top - tipRect.height - 6;
  if (top < 4) top = anchorRect.bottom + 6;
  let left = anchorRect.left;
  if (left + tipRect.width > window.innerWidth - 4) left = window.innerWidth - tipRect.width - 4;
  if (left < 4) left = 4;
  tip.style.top = `${top}px`;
  tip.style.left = `${left}px`;
  faellesFieldTooltipEl = tip;
}
function faellesHideFieldTooltip() {
  if (faellesFieldTooltipEl) { faellesFieldTooltipEl.remove(); faellesFieldTooltipEl = null; }
}

// ── Authenticated API (mirrors forms.js's formsResolvePassword/formsApi) ──
function faellesResolvePassword() {
  const auth = (typeof getSiteAuth === 'function') ? getSiteAuth() : null;
  if (auth && auth.password) return auth.password;
  let pin = '';
  try { pin = sessionStorage.getItem('matrevy-manus-pin') || ''; } catch (e) { /* ignore */ }
  if (!pin) {
    pin = (prompt('Indtast adgangskoden:') || '').trim();
    if (!pin) return null;
  }
  return pin;
}

function faellesMapError(status) {
  if (status === 401 || status === 403) return 'Forkert eller utilstrækkelig adgangskode. Log ind igen.';
  if (status === 404) return 'Ikke fundet. Genindlæs siden og prøv igen.';
  return 'Der opstod en serverfejl. Prøv igen senere.';
}

// Returns { ok: true, data } or { ok: false, message }.
async function faellesApi(action, body) {
  const password = faellesResolvePassword();
  if (!password) return { ok: false, message: '' };
  let res;
  try {
    res = await fetch(SITE_API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, password, ...(body || {}) }),
    });
  } catch (e) {
    return { ok: false, message: 'Kunne ikke oprette forbindelse til serveren. Tjek din internetforbindelse.' };
  }
  // Require a real {ok:true} JSON body — a PHP fatal error (or a WAF
  // challenge) can come back as HTTP 200 with an HTML body, and must NOT
  // be mistaken for success.
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) {
    const detail = data && typeof data.error === 'string' ? data.error : '';
    const base = faellesMapError(res.status);
    return { ok: false, message: detail ? `${base} (${detail})` : base };
  }
  if (!data || data.ok !== true) {
    const detail = data && typeof data.error === 'string' ? data.error : '';
    return { ok: false, message: detail ? `Serverfejl: ${detail}` : 'Uventet svar fra serveren. Prøv igen senere.' };
  }
  return { ok: true, data };
}

// ── Fields — fixed, not boss-configurable ────────────────────
const FAELLES_FIELDS = [
  { id: 'navn', label: 'Navn', required: true },
  { id: 'madforbehold', label: 'Madforbehold', required: false },
];

// ── Day columns: live CALENDAR_DATA events + this document's own private
// "extra" days, minus whichever are hidden, from the sheet's
// period ─────────────────────────────────────────────
// The calendar half is never stored here — mirrors formsOptionsFromRehearsals
// in js/forms.js, so it always reflects the current public calendar. A
// local override (mirroring calendar.js's own calendarOverride) means a
// date added via Kalender elsewhere shows up here immediately, without
// waiting for the embed pipeline to regenerate calendar-data.js. The extra
// half (faellesState.extraDays) is Fællesspisning-only — added via the "+"
// button below, stored on this page's own private document, never written
// to the public `calendar` resource (so it does NOT create a Kalender
// event). Every column — calendar or extra — is removable from the bottom
// row's "✕": a calendar-sourced column only gets hidden from this sheet
// (its id added to faellesState.hiddenDays, the real event untouched),
// while an extra column is deleted outright, since nothing else
// references it. Compact d/m label (not formatDaDateShort's
// weekday-inclusive form) since the header needs many narrow columns —
// matches the reference spreadsheet's own "8/11" style.
//
// Kalender never clears out a finished revy's own days, so its days are only
// taken from the sheet's period (`startDate`/`endDate`, Boss Box -> Periode;
// no end date = everything from the start on). Afslut revyen starts the next
// period the day after it. Extra days always show, whatever the period.

let faellesCalendarOverride = (typeof siteLoadOverride === 'function') ? siteLoadOverride('calendar') : null;

function faellesEffectiveCalendarEvents() {
  if (faellesCalendarOverride) return faellesCalendarOverride;
  return (typeof CALENDAR_DATA !== 'undefined' && Array.isArray(CALENDAR_DATA)) ? CALENDAR_DATA : [];
}

function faellesRehearsalColumns() {
  const hidden = (faellesState && faellesState.hiddenDays) || [];
  const { startDate = '', endDate = '' } = faellesState || {};
  const inRange = (date) => date >= startDate && (!endDate || date <= endDate);
  const fromCalendar = faellesEffectiveCalendarEvents()
    .filter((ev) => ev.category === 'ove' || ev.category === 'forestilling')
    .filter((ev) => !hidden.includes(ev.id))
    .filter((ev) => inRange(ev.date))
    .map((ev) => ({ id: ev.id, date: ev.date, title: ev.title || '', extra: false }));
  const fromExtra = ((faellesState && faellesState.extraDays) || [])
    .map((d) => ({ id: d.id, date: d.date, title: d.title || '', extra: true }));
  // One meal a day: every source on the same date (several Kalender
  // events, an extra day) becomes one column. `id` is the first source's
  // and is where a checkbox writes; `ids` holds all of them, so an override
  // saved while they were separate columns still counts, and `parts` lets
  // removing the column hide/delete every source.
  const byDate = new Map();
  for (const c of fromCalendar.concat(fromExtra)) {
    if (!byDate.has(c.date)) byDate.set(c.date, []);
    byDate.get(c.date).push(c);
  }
  return [...byDate.keys()].sort().map((date) => {
    const parts = byDate.get(date);
    const d = (typeof parseIsoDate === 'function') ? parseIsoDate(date) : new Date(date);
    // `date` (raw ISO, kept alongside the display `label`) is what the
    // opt-out default (faellesIsDayChecked) compares against a row's
    // own createdAt.
    return {
      id: parts[0].id,
      ids: parts.map((p) => p.id),
      parts,
      date,
      label: `${d.getDate()}/${d.getMonth() + 1}`,
      title: [...new Set(parts.map((p) => p.title).filter(Boolean))].join(' · '),
      extra: parts.every((p) => p.extra),
    };
  });
}

// ── Opt-out attendance model ──────────────────────────────────
// A day column defaults to checked (attending) once a row's own createdAt
// date has passed — "everyone is automatically signed up for every day,
// starting the day they fill out the form" — and unchecked before it (a
// day that already existed before someone signed up isn't retroactively
// theirs). `row.dayOverrides` ({dayId: bool}) holds only the explicit
// deviations from that default: an opted-out future day, or a manually
// opted-in day predating the row. A row with no overrides at all — every
// legacy row from before this model existed included, since the field is
// simply absent there — is exactly the "auto-signed-up" default with
// nothing overridden, so no data migration was needed to introduce this.
function faellesRowJoinDate(row) {
  if (row.createdAt) return String(row.createdAt).slice(0, 10);
  // An unsaved draft row (still being filled in right now) has no
  // createdAt yet — treat "today" as its eventual join date so the draft
  // previews the same auto-checked-forward state it'll get once saved.
  return (typeof todayIso === 'function') ? todayIso() : new Date().toISOString().slice(0, 10);
}

// A saved row keeps the mode stamped on it at creation (none = it predates
// the setting = 'out'); an unsaved draft previews the sheet's current one,
// which is what the server will stamp on it.
function faellesRowMode(row) {
  if (row.id === null) return (faellesState && faellesState.attendanceMode) || 'out';
  return row.attendanceMode === 'in' ? 'in' : 'out';
}

function faellesDayDefault(row, col) {
  if (faellesRowMode(row) === 'in') return false;
  return col.date >= faellesRowJoinDate(row);
}

// A server reply's rows with `dayOverrides` forced to a plain object. An
// array (an empty `{}` that PHP re-encoded as `[]`) would swallow every
// checkbox change: JSON.stringify drops named properties on an array.
function faellesNormalizeRows(rows) {
  for (const row of rows) {
    const o = row.dayOverrides;
    if (!o || typeof o !== 'object' || Array.isArray(o)) row.dayOverrides = {};
  }
  return rows;
}

function faellesIsDayChecked(row, col) {
  const overrides = row.dayOverrides || {};
  for (const id of col.ids || [col.id]) {
    if (Object.prototype.hasOwnProperty.call(overrides, id)) return !!overrides[id];
  }
  return faellesDayDefault(row, col);
}

// ── Closing time ──────────────────────────────────────────────
// A day column closes at `closeTime` (admin-set, default 14:00, Danish
// time) on its own date and stays closed on every later date. Only an
// admin can still change a closed day's checkboxes; the server enforces
// the same rule (faelles_touches_closed_day → 403 day_closed).
const FAELLES_DEFAULT_CLOSE_TIME = '14:00';

function faellesValidCloseTime(value) {
  return (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)) ? value : FAELLES_DEFAULT_CLOSE_TIME;
}

// Today's date and the time in Copenhagen, whatever the device's own timezone.
function faellesCopenhagenNow() {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date())) parts[p.type] = p.value;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function faellesIsDayClosed(col) {
  const now = faellesCopenhagenNow();
  if (col.date < now.date) return true;
  const closeTime = (faellesState && faellesState.closeTime) || FAELLES_DEFAULT_CLOSE_TIME;
  return col.date === now.date && now.time >= closeTime;
}

function faellesIsAdmin() {
  return typeof siteHasLevel === 'function' && siteHasLevel('admin');
}

function faellesCanEditDay(col) {
  return faellesIsAdmin() || !faellesIsDayClosed(col);
}

const FAELLES_CLOSED_TITLE = 'Lukket for tilmelding';

// Applies the closed state to one rendered checkbox.
function faellesApplyDayLock(cb, col) {
  const locked = !faellesCanEditDay(col);
  cb.disabled = locked;
  if (locked) cb.title = FAELLES_CLOSED_TITLE;
  else cb.removeAttribute('title');
}

// The page can stay open across the closing moment: every 30 s, re-apply
// the lock in place (no re-render, so focus and in-flight edits survive)
// once the set of closed days has changed.
let faellesClosedKey = '';
function faellesRefreshDayLocks() {
  if (!faellesState) return;
  const columns = faellesRehearsalColumns();
  const key = columns.filter(faellesIsDayClosed).map((c) => c.id).join('|');
  if (key === faellesClosedKey) return;
  faellesClosedKey = key;
  const byId = new Map(columns.map((c) => [c.id, c]));
  document.querySelectorAll('.faelles-table [data-day-id]').forEach((node) => {
    const col = byId.get(node.dataset.dayId);
    if (!col) return;
    if (node.tagName === 'TH') node.classList.toggle('faelles-col-closed', faellesIsDayClosed(col));
    else if (node.tagName === 'INPUT') faellesApplyDayLock(node, col);
  });
}

// Admin: the menu button top-left in the sheet card's toolbar.
function faellesBuildCloseTimeButton(root) {
  const btn = el('button', 'site-field-btn site-toolbar-control faelles-close-time-btn');
  btn.type = 'button';
  btn.title = 'Vælg hvornår en dag lukker for tilmelding på selve dagen';
  btn.appendChild(el('span', 'site-field-text', `Lukker kl. ${faellesState.closeTime}`));
  btn.appendChild(el('span', 'site-field-chevron', '▾'));
  btn.addEventListener('click', () => {
    siteToggleFieldPopup(btn, () => {
      siteOpenTimePicker(btn, faellesState.closeTime, async (time) => {
        if (!time || time === faellesState.closeTime) return; // "Ingen tid" isn't an option here
        faellesSavesPending++;
        const result = await faellesApi('faelles_set_close_time', { closeTime: time });
        faellesSavesPending--;
        if (!result.ok) {
          if (result.message) siteShowToast(result.message);
          return;
        }
        faellesState.closeTime = faellesValidCloseTime(result.data.closeTime);
        if (typeof result.data.notice === 'string') faellesState.notice = result.data.notice;
        siteShowToast(`Dagene lukker nu kl. ${faellesState.closeTime}`);
        faellesRender(root);
      });
    });
  });
  return btn;
}

// The toolbar's left cell: the count, with the admin's closing-time button first.
function faellesBuildToolbarLeft(root, withCount) {
  const left = el('div', 'faelles-toolbar-left');
  if (faellesIsAdmin()) left.appendChild(faellesBuildCloseTimeButton(root));
  if (withCount) left.appendChild(el('div', 'faelles-count', `${faellesState.rows.length} tilmeldt${faellesState.rows.length === 1 ? '' : 'e'}`));
  return left;
}

// ── State ─────────────────────────────────────────────────────
// One loaded document, live-synced from every successful write's server
// response — not a batched draft (unlike the removed Ark page's
// sheetState), since edits commit individually on blur/change.
let faellesState = null; // { rows, connection, extraDays, hiddenDays, attendanceMode, notice, subNotice, closeTime, columnWidths, updatedAt } once loaded

function faellesRowHasContent(row) {
  return (row.answers.navn || '').trim() !== '';
}

// ── Load + render ─────────────────────────────────────────────
async function faellesLoad(root) {
  root.replaceChildren();
  root.appendChild(el('p', 'faelles-count', 'Indlæser…'));
  const result = await faellesApi('faelles_read', {});
  if (!result.ok) {
    root.replaceChildren();
    const card = el('section', 'card');
    card.appendChild(el('p', 'faelles-error', result.message || 'Kunne ikke indlæse Fællesspisning.'));
    root.appendChild(card);
    return;
  }
  faellesState = {
    rows: faellesNormalizeRows(result.data.rows || []),
    connection: result.data.connection || null,
    extraDays: result.data.extraDays || [],
    hiddenDays: result.data.hiddenDays || [],
    startDate: result.data.startDate || '',
    endDate: result.data.endDate || '',
    attendanceMode: result.data.attendanceMode === 'in' ? 'in' : 'out',
    notice: typeof result.data.notice === 'string' ? result.data.notice : '',
    subNotice: typeof result.data.subNotice === 'string' ? result.data.subNotice : '',
    closeTime: faellesValidCloseTime(result.data.closeTime),
    columnWidths: (result.data.columnWidths && typeof result.data.columnWidths === 'object') ? result.data.columnWidths : {},
    egenbetaling: Number(result.data.egenbetaling) || 0,
    updatedAt: result.data.updatedAt || null,
  };
  faellesRender(root);
}

// ── Madark / Oversigt toggle (revyst+) ────────────────────────
// Revyster can switch the sheet card between the table ("Madark") and
// satyr's per-day overview ("Oversigt"), built from the same faellesState.
// Per browser in localStorage; every faellesRender keeps the chosen view.
const FAELLES_VIEW_KEY = 'matrevy-faelles-view';
let faellesView = (() => {
  try { return localStorage.getItem(FAELLES_VIEW_KEY) === 'oversigt' ? 'oversigt' : 'ark'; } catch { return 'ark'; }
})();

// The shared segmented toggle (.site-segmented, like Kalender's Måned/Liste).
function faellesBuildViewToggle(root) {
  const wrap = el('div', 'site-segmented faelles-view-toggle');
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', 'Visning');
  for (const [view, label] of [['ark', 'Madark'], ['oversigt', 'Oversigt']]) {
    const btn = el('button', faellesView === view ? 'active' : '', label);
    btn.type = 'button';
    btn.setAttribute('aria-pressed', faellesView === view ? 'true' : 'false');
    btn.addEventListener('click', () => {
      if (faellesView === view) return;
      faellesView = view;
      try { localStorage.setItem(FAELLES_VIEW_KEY, faellesView); } catch { /* per-browser convenience only */ }
      faellesHideFieldTooltip();
      faellesRender(root);
    });
    wrap.appendChild(btn);
  }
  return wrap;
}

function faellesRender(root) {
  root.replaceChildren();
  if (!faellesState) return;

  // The Boss Box is always the last card on the page.
  const isBoss = typeof siteHasLevel === 'function' && siteHasLevel('boss');

  if (faellesView === 'oversigt') {
    root.appendChild(faellesBuildSummaryCard(root));
    if (isBoss) root.appendChild(faellesBuildBossBox(root));
    return;
  }

  const card = el('section', 'card');

  const toolbar = el('div', 'faelles-toolbar');
  toolbar.appendChild(faellesBuildToolbarLeft(root, true));
  toolbar.appendChild(faellesBuildNotice());
  toolbar.appendChild(faellesBuildViewToggle(root));
  card.appendChild(toolbar);

  card.appendChild(el('div', 'faelles-error'));

  const wrap = el('div', 'faelles-table-wrap');
  // A stray mouseenter can leave the fixed tooltip anchored to a field
  // that's since scrolled out from under it — drop it on any scroll.
  wrap.addEventListener('scroll', faellesHideFieldTooltip);
  const table = faellesBuildTable(root);
  wrap.appendChild(table);
  card.appendChild(wrap);

  root.appendChild(card);
  if (isBoss) root.appendChild(faellesBuildBossBox(root));
  // The sheet scrolls with the page; its header row follows it down.
  siteStickyHead(table.tHead);
  faellesClosedKey = faellesRehearsalColumns().filter(faellesIsDayClosed).map((c) => c.id).join('|');
}

// ── Satyr: per-day summary without names ──────────────────────
// A satyr gets faelles_summary instead of faelles_read: every row has only
// its attendance fields and Madforbehold. The same faellesState shape, so
// faellesRehearsalColumns()/faellesIsDayChecked() work unchanged; shown as
// one card per day from today on, like Øveplan's Lokalebooking/Fravær strip.
async function faellesLoadSummary(root) {
  root.replaceChildren();
  root.appendChild(el('p', 'faelles-count', 'Indlæser…'));
  const result = await faellesApi('faelles_summary', {});
  if (!result.ok) {
    root.replaceChildren();
    const card = el('section', 'card');
    card.appendChild(el('p', 'faelles-error', result.message || 'Kunne ikke indlæse Fællesspisning.'));
    root.appendChild(card);
    return;
  }
  faellesState = {
    rows: faellesNormalizeRows(result.data.rows || []),
    connection: null,
    extraDays: result.data.extraDays || [],
    hiddenDays: result.data.hiddenDays || [],
    startDate: result.data.startDate || '',
    endDate: result.data.endDate || '',
    attendanceMode: 'out',
    notice: typeof result.data.notice === 'string' ? result.data.notice : '',
    subNotice: typeof result.data.subNotice === 'string' ? result.data.subNotice : '',
    closeTime: faellesValidCloseTime(result.data.closeTime),
    columnWidths: {},
    updatedAt: null,
  };
  faellesRenderSummaryView(root);
}

function faellesRenderSummaryView(root) {
  root.replaceChildren();
  root.appendChild(faellesBuildSummaryCard(null));
}

// The overview card. With `toggleRoot` (revyst+, from faellesRender) the
// notice sits in the sheet's toolbar grid with the Madark button on the
// right; satyr gets just the notice.
function faellesBuildSummaryCard(toggleRoot) {
  const card = el('section', 'card');
  // Only the bold notice; the sub line is about the sign-up form, which a
  // satyr doesn't use.
  const notice = el('div', 'faelles-notice-wrap');
  notice.appendChild(faellesBuildNoticeLine('notice', 'faelles-notice', 'Besked over arket'));
  if (toggleRoot) {
    const toolbar = el('div', 'faelles-toolbar faelles-summary-toolbar');
    toolbar.appendChild(faellesBuildToolbarLeft(toggleRoot, false));
    toolbar.appendChild(notice);
    toolbar.appendChild(faellesBuildViewToggle(toggleRoot));
    card.appendChild(toolbar);
  } else {
    card.appendChild(notice);
  }

  const today = (typeof todayIso === 'function') ? todayIso() : new Date().toISOString().slice(0, 10);
  const columns = faellesRehearsalColumns().filter((col) => col.date >= today);
  if (!columns.length) {
    card.appendChild(el('p', 'faelles-summary-note', 'Der er ingen kommende dage.'));
    return card;
  }

  const list = el('div', 'faelles-days');
  for (const col of columns) list.appendChild(faellesBuildSummaryDay(col));
  card.appendChild(list);
  return card;
}

// One day: date + headcount on the left, Madforbehold (one per line) in a
// wide column on the right.
function faellesBuildSummaryDay(col) {
  const day = el('div', 'faelles-day');

  const main = el('div', 'faelles-day-main');
  const head = el('div', 'faelles-day-head');
  if (col.title) head.appendChild(el('div', 'faelles-day-title', col.title));
  head.title = col.title;
  const d = parseIsoDate(col.date);
  const weekday = DA_WEEKDAYS_SHORT[(d.getDay() + 6) % 7];
  head.appendChild(el('div', 'faelles-day-date', `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} ${col.label}`));
  main.appendChild(head);
  const attendees = faellesState.rows.filter((r) => faellesIsDayChecked(r, col));
  main.appendChild(el('div', 'faelles-day-count', String(attendees.length)));
  main.appendChild(el('div', 'faelles-day-count-label', attendees.length === 1 ? 'tilmeldt' : 'tilmeldte'));
  day.appendChild(main);

  // Same preference written by several people → one line with a count.
  const prefs = new Map();
  let withPrefs = 0;
  for (const row of attendees) {
    const text = (row.answers.madforbehold || '').trim();
    if (!text) continue;
    withPrefs++;
    const key = text.toLocaleLowerCase('da');
    if (prefs.has(key)) prefs.get(key).count++;
    else prefs.set(key, { text, count: 1 });
  }
  // Short preferences first, longer comments last; alphabetical within the
  // same word count.
  const wordCount = (text) => text.split(/\s+/).length;
  const sorted = [...prefs.values()].sort((a, b) =>
    wordCount(a.text) - wordCount(b.text) || a.text.localeCompare(b.text, 'da', { sensitivity: 'base' }));

  const side = el('div', 'faelles-day-side');
  const sideHead = el('div', 'faelles-day-prefs-head');
  side.appendChild(sideHead);
  day.appendChild(side);
  if (!sorted.length) {
    sideHead.textContent = 'Ingen madforbehold';
    sideHead.classList.add('faelles-day-none');
    return day;
  }

  sideHead.textContent = `Madforbehold (${withPrefs})`;
  const ul = el('ul', 'faelles-day-prefs');
  for (const p of sorted) ul.appendChild(el('li', '', p.count > 1 ? `${p.text} (${p.count})` : p.text));
  side.appendChild(ul);
  return day;
}

// ── Notice centered above the sheet (boss/admin edit it in place) ──
// Two lines: the bold `notice` and the plain `subNotice` under it. Plain text
// below boss; boss/admin get inline-styled inputs (Fællesspisning's own
// inline field recipe) that save on blur/Enter.
function faellesBuildNotice() {
  const wrap = el('div', 'faelles-notice-wrap');
  wrap.appendChild(faellesBuildNoticeLine('notice', 'faelles-notice', 'Besked over arket'));
  wrap.appendChild(faellesBuildNoticeLine('subNotice', 'faelles-notice faelles-notice-sub', 'Ekstra linje over arket'));
  return wrap;
}

function faellesBuildNoticeLine(key, className, label) {
  if (!(typeof siteHasLevel === 'function' && siteHasLevel('boss'))) {
    return faellesState[key] ? el('div', className, faellesState[key]) : document.createDocumentFragment();
  }
  // A one-line textarea rather than an <input>, so a long line wraps on a
  // narrow screen instead of scrolling sideways; Enter still saves (no
  // line breaks), and the height follows the text (faellesFitNoticeInput).
  const input = document.createElement('textarea');
  input.rows = 1;
  input.className = `site-inline-field ${className} faelles-notice-input`;
  input.maxLength = 200;
  input.value = faellesState[key];
  input.placeholder = 'Tilføj en besked…';
  input.setAttribute('aria-label', label);
  const setValue = (value) => { input.value = value; faellesFitNoticeInput(input); };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    else if (e.key === 'Escape') { setValue(faellesState[key]); input.blur(); }
  });
  input.addEventListener('input', () => {
    // A pasted line break becomes a space (the notice is a single line).
    if (/[\r\n]/.test(input.value)) input.value = input.value.replace(/\s*[\r\n]+\s*/g, ' ');
    faellesFitNoticeInput(input);
  });
  input.addEventListener('blur', async () => {
    const value = input.value.trim();
    if (value === faellesState[key]) { setValue(value); return; }
    faellesSavesPending++;
    const result = await faellesApi('faelles_set_notice', { [key]: value });
    faellesSavesPending--;
    if (!result.ok) {
      setValue(faellesState[key]);
      if (result.message) siteShowToast(result.message);
      return;
    }
    faellesState[key] = result.data[key];
    setValue(faellesState[key]);
  });
  // Not measurable until it's in the document.
  requestAnimationFrame(() => faellesFitNoticeInput(input));
  return input;
}

function faellesFitNoticeInput(input) {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight + 2}px`; // + the 1px borders (border-box)
}

// The notice's width follows the window, so its wrapping (and height) does too.
window.addEventListener('resize', () => {
  document.querySelectorAll('textarea.faelles-notice-input').forEach(faellesFitNoticeInput);
});

// ── Boss Box (boss/admin settings, last on the page) ─────────
// The shared .site-boss-box. Open on every page load; kept in memory only,
// so it keeps its state across faellesRender's re-renders.
let faellesBossBoxOpen = true;

function faellesBuildBossBox(root) {
  const card = el('section', 'card site-boss-box faelles-boss-card');
  const body = el('div', 'site-collapse-body');
  const { heading } = siteCollapseHeading('h2', 'Boss Box', {
    open: faellesBossBoxOpen,
    body,
    onToggle: (open) => { faellesBossBoxOpen = open; },
  });
  card.append(heading, body);

  const connectSection = el('div', 'faelles-boss-section');
  connectSection.appendChild(el('h3', null, 'Forbind til formular'));
  connectSection.appendChild(el('p', 'faelles-boss-hint',
    'Forbind arket til en formular fra Formularer, og vælg hvilke felter der svarer til Navn og Madforbehold. '
    + 'Alle nuværende og fremtidige svar bliver automatisk tilføjet som rækker. '
    + 'Fjerner du forbindelsen, bliver rækkerne stående.'));
  const connectRow = el('div', 'faelles-boss-field');
  const connection = faellesState.connection;
  connectRow.appendChild(el('span', 'faelles-boss-status' + (connection ? ' faelles-boss-status-on' : ''),
    connection ? `Forbundet til: ${connection.formTitle || 'formular'}` : 'Ikke forbundet'));
  const connectBtn = faellesBtn(connection ? 'Skift forbindelse' : 'Forbind');
  connectBtn.addEventListener('click', () => faellesOpenConnectModal(root));
  connectRow.appendChild(connectBtn);
  connectSection.appendChild(connectRow);
  body.appendChild(connectSection);

  const modeSection = el('div', 'faelles-boss-section');
  modeSection.appendChild(el('h3', null, 'Tilmelding for nye rækker'));
  modeSection.appendChild(el('p', 'faelles-boss-hint',
    'Gælder kun rækker der tilføjes fremover.'));
  const modeOptions = [
    { value: 'out', label: 'Automatisk tilmeldt alle dage' },
    { value: 'in', label: 'Ikke tilmeldt nogen dage' },
  ];
  const picker = siteCreateDropdownField(modeOptions, faellesState.attendanceMode);
  picker.classList.add('site-toolbar-control', 'faelles-boss-select');
  picker.setAttribute('aria-label', 'Tilmelding for nye rækker');
  picker.addEventListener('change', async () => {
    const previous = faellesState.attendanceMode;
    const mode = picker.value;
    if (mode === previous) return;
    const result = await faellesApi('faelles_set_attendance_mode', { mode });
    if (!result.ok) {
      picker.value = previous;
      if (result.message) siteShowToast(result.message);
      return;
    }
    faellesState.attendanceMode = result.data.attendanceMode;
    siteShowToast(faellesState.attendanceMode === 'in'
      ? 'Nye rækker starter uden tilmeldte dage'
      : 'Nye rækker bliver automatisk tilmeldt');
  });
  const modeRow = el('div', 'faelles-boss-field');
  modeRow.appendChild(el('label', 'faelles-boss-label', 'Nye rækker er'));
  modeRow.appendChild(picker);
  modeSection.appendChild(modeRow);
  body.appendChild(modeSection);

  body.appendChild(faellesBuildPeriodSection(root));
  if (faellesIsAdmin()) body.appendChild(faellesBuildEgenbetalingSection());

  return card;
}

// ── Periode (boss, in the Boss Box) ───────────────────────────
// Which dates the day columns are taken from Kalender for. Saved as soon as
// a date is picked. A new sheet has no end date until one is picked.
function faellesBuildPeriodSection(root) {
  const section = el('div', 'faelles-boss-section');
  section.appendChild(el('h3', null, 'Periode'));
  section.appendChild(el('p', 'faelles-boss-hint',
    'Øvedage og forestillinger i perioden hentes fra Kalenderen. Dage uden for perioden vises ikke og tæller ikke med i '
    + 'egenbetalingen. Dage, der er tilføjet direkte i madarket, vises altid.'));
  const startField = siteCreateDateField(faellesState.startDate);
  const endField = siteCreateDateField(faellesState.endDate);
  startField.setAttribute('aria-label', 'Startdato');
  endField.setAttribute('aria-label', 'Slutdato');
  // The field's own text has no year, and a period can cross New Year.
  const paint = () => {
    for (const [field, empty] of [[startField, 'Vælg dato'], [endField, 'Ingen slutdato']]) {
      field.querySelector('.site-field-text').textContent = field.value ? formatDaDate(field.value) : empty;
    }
  };
  const save = async (startDate, endDate) => {
    const reset = () => {
      startField.value = faellesState.startDate;
      endField.value = faellesState.endDate;
      paint();
    };
    if (startDate === faellesState.startDate && endDate === faellesState.endDate) return;
    if (endDate && endDate < startDate) {
      siteShowToast('Slutdatoen skal ligge efter startdatoen.');
      reset();
      return;
    }
    const result = await faellesApi('faelles_set_period', { startDate, endDate: endDate || null });
    if (!result.ok) {
      reset();
      if (result.message) siteShowToast(result.message);
      return;
    }
    faellesState.startDate = result.data.startDate;
    faellesState.endDate = result.data.endDate || '';
    siteShowToast('Periode gemt');
    faellesRender(root);
  };
  const row = el('div', 'faelles-boss-field');
  // One group per date, so a phone stacks the two dates, not every part.
  const from = el('div', 'faelles-period-date');
  from.append(el('span', 'faelles-boss-label', 'Fra'), startField);
  const to = el('div', 'faelles-period-date');
  to.append(el('span', 'faelles-boss-label', 'til'), endField);
  row.append(from, to);
  for (const field of [startField, endField]) {
    field.classList.add('site-toolbar-control', 'faelles-boss-select');
    field.addEventListener('change', () => save(startField.value, endField.value));
  }
  paint();
  section.appendChild(row);
  return section;
}

// ── Egenbetaling (admin, in the Boss Box) ─────────────────────
// Only the amount is set here. What it comes to per meal and per person is
// shown on Budget's Stregregnskab (the Mad column), deliberately not on
// this page, where every revyst can see the sheet.
function faellesFormatAmount(n) {
  // No thousands separator, so the shown value parses back unchanged.
  return n ? n.toLocaleString('da-DK', { minimumFractionDigits: 0, maximumFractionDigits: 2, useGrouping: false }) : '';
}

function faellesBuildEgenbetalingSection() {
  const section = el('div', 'faelles-boss-section');
  section.appendChild(el('h3', null, 'Egenbetaling'));
  section.appendChild(el('p', 'faelles-boss-hint',
    'Beløbet fordeles ligeligt på alle måltider i madarket, så hvert måltid koster det samme for alle. '
    + 'Hvad hver person skal betale, står under Stregregnskab på Budget-siden.'));
  const row = el('div', 'faelles-boss-field');
  const label = el('label', 'faelles-boss-label', 'Beløb i alt');
  const input = document.createElement('input');
  input.type = 'text';
  input.inputMode = 'decimal';
  input.id = 'faelles-egenbetaling';
  input.className = 'faelles-egenbetaling-input';
  input.placeholder = '0';
  input.value = faellesFormatAmount(faellesState.egenbetaling);
  label.htmlFor = input.id;
  const save = async () => {
    const raw = input.value.trim();
    const amount = raw === '' ? 0 : Number(raw.replace(/\s/g, '').replace(',', '.'));
    if (!Number.isFinite(amount) || amount < 0) {
      siteShowToast('Skriv et beløb i kroner, fx 2500 eller 2500,50.');
      input.value = faellesFormatAmount(faellesState.egenbetaling);
      return;
    }
    if (Math.round(amount * 100) === Math.round(faellesState.egenbetaling * 100)) {
      input.value = faellesFormatAmount(faellesState.egenbetaling);
      return;
    }
    const result = await faellesApi('faelles_set_egenbetaling', { amount });
    if (!result.ok) {
      input.value = faellesFormatAmount(faellesState.egenbetaling);
      if (result.message) siteShowToast(result.message);
      return;
    }
    faellesState.egenbetaling = Number(result.data.egenbetaling) || 0;
    input.value = faellesFormatAmount(faellesState.egenbetaling);
    siteShowToast('Egenbetaling gemt');
  };
  input.addEventListener('change', save);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') {
      input.value = faellesFormatAmount(faellesState.egenbetaling);
      input.blur();
    }
  });
  // The boxed .edit-field look (a wrapper class), matching the dropdown
  // above it rather than an unboxed in-place field.
  const box = el('span', 'edit-field faelles-egenbetaling-field');
  box.appendChild(input);
  row.append(label, box, el('span', 'faelles-boss-label', 'kr.'));
  section.appendChild(row);
  return section;
}

function faellesBuildTable(root) {
  const columns = faellesRehearsalColumns();
  // Boss/admin only: adding/removing rows and day columns, resizing. A
  // revyst only edits existing rows (rows come in through the connected form).
  const canManage = typeof siteHasLevel === 'function' && siteHasLevel('boss');

  const table = el('table', 'faelles-table site-sheet site-sheet-lines');
  faellesApplyColumnWidths(table);

  const thead = el('thead');
  const headRow = el('tr');
  for (const f of FAELLES_FIELDS) {
    const th = el('th', `faelles-col-field faelles-col-${f.id}`);
    th.appendChild(el('div', 'faelles-clip', f.label));
    if (canManage) th.appendChild(faellesColumnResizer(f, th, table));
    headRow.appendChild(th);
  }
  for (const col of columns) {
    const th = el('th', 'faelles-col-day', col.label);
    th.dataset.dayId = col.id;
    if (faellesIsDayClosed(col)) th.classList.add('faelles-col-closed');
    if (col.title) {
      th.addEventListener('mouseenter', () => faellesShowFieldTooltip(th, col.title));
      th.addEventListener('mouseleave', faellesHideFieldTooltip);
    }
    headRow.appendChild(th);
  }
  if (canManage) {
    const addDateTh = el('th', 'faelles-col-day');
    const addDateBtn = faellesAddPlusBtn('Tilføj dato');
    addDateBtn.addEventListener('click', () => faellesOpenQuickAddDateModal(root));
    addDateTh.appendChild(addDateBtn);
    headRow.appendChild(addDateTh);
  }
  if (canManage) headRow.appendChild(el('th', '', ''));
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = el('tbody');
  // Alphabetical by Navn (Danish collation — æøå sort after z), not
  // insertion/signup order.
  const sortedRows = faellesState.rows.slice()
    .sort((a, b) => (a.answers.navn || '').localeCompare(b.answers.navn || '', 'da', { sensitivity: 'base' }));
  for (const row of sortedRows) {
    tbody.appendChild(faellesRenderRow(row, columns, canManage));
  }
  // Bottom row: "Tilføj række" (under the Navn/Madforbehold columns) plus
  // one "✕" per day column, at the same row — every day column is
  // removable from the sheet here, calendar-sourced or extra alike (see
  // faellesOpenDeleteDayConfirm for what "removable" means per source).
  const addRow = el('tr', 'faelles-add-row');
  // Sits under the Navn column only (not colSpan'd across Madforbehold too)
  // and reuses .faelles-col-navn so it's sticky at exactly the same width
  // as every other row's Navn cell — a colSpan'd sticky cell would cover
  // Navn+Madforbehold's combined width, hiding a day column's own "✕" one
  // column too early.
  const addCell = el('td', 'faelles-add-row-plus-cell faelles-col-navn');
  const addBtn = faellesAddPlusBtn('Tilføj række');
  addBtn.addEventListener('click', () => {
    const draft = { id: null, answers: { navn: '', madforbehold: '' }, dayOverrides: {} };
    const tr = faellesRenderRow(draft, columns, canManage);
    tbody.insertBefore(tr, addRow);
    const firstInput = tr.querySelector('input[type="text"]');
    if (firstInput) firstInput.focus();
  });
  addCell.appendChild(addBtn);
  addRow.appendChild(addCell);
  addRow.appendChild(el('td')); // filler under the Madforbehold column

  for (const col of columns) {
    const td = el('td', 'faelles-col-day');
    if (canManage) {
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'site-icon-btn site-icon-btn-sm site-icon-btn-danger faelles-col-day-remove';
      removeBtn.title = col.extra ? 'Fjern dato' : 'Fjern dato fra arket';
      removeBtn.setAttribute('aria-label', removeBtn.title);
      removeBtn.textContent = '✕';
      removeBtn.addEventListener('click', () => faellesOpenDeleteDayConfirm(col, root));
      td.appendChild(removeBtn);
    }
    addRow.appendChild(td);
  }
  addRow.appendChild(el('td')); // filler under the header's add-date "+" column
  addRow.appendChild(el('td')); // filler under the trailing per-row remove column

  if (canManage) tbody.appendChild(addRow);
  table.appendChild(tbody);

  const summary = faellesBuildSummaryBody(columns, canManage);
  table.appendChild(summary);

  return table;
}

// ── Resizable Navn/Madforbehold columns (boss/admin) ─────────
// Bandet's grip recipe (bandColumnResizer), but the table keeps its auto
// layout (the day columns size themselves): a dragged width is set on the
// table as --faelles-w-<id> plus a .faelles-sized-<id> class, which pins
// every cell of that column (faellesspisning.css). Shared for everyone,
// stored on the document; double-click goes back to the default.
const FAELLES_MIN_COL_WIDTH = 64;

function faellesApplyColumnWidths(table) {
  for (const f of FAELLES_FIELDS) {
    const px = faellesState.columnWidths[f.id];
    const sized = Number.isInteger(px);
    table.classList.toggle(`faelles-sized-${f.id}`, sized);
    if (sized) table.style.setProperty(`--faelles-w-${f.id}`, `${px}px`);
    else table.style.removeProperty(`--faelles-w-${f.id}`);
  }
}

function faellesColumnResizer(f, th, table) {
  const grip = el('div', 'faelles-col-resizer');
  grip.title = 'Træk for at ændre bredden (dobbeltklik for standard)';
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.classList.add('active');
    faellesHideFieldTooltip();
    const startX = e.clientX;
    const startWidth = Math.round(th.getBoundingClientRect().width);
    const before = faellesState.columnWidths[f.id];
    const onMove = (ev) => {
      faellesState.columnWidths[f.id] = Math.min(1000, Math.max(FAELLES_MIN_COL_WIDTH, Math.round(startWidth + ev.clientX - startX)));
      faellesApplyColumnWidths(table);
    };
    const onUp = () => {
      grip.removeEventListener('pointermove', onMove);
      grip.removeEventListener('pointerup', onUp);
      grip.removeEventListener('pointercancel', onUp);
      grip.classList.remove('active');
      if (faellesState.columnWidths[f.id] !== before) faellesSaveColumnWidths();
    };
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('pointerup', onUp);
    grip.addEventListener('pointercancel', onUp);
  });
  grip.addEventListener('dblclick', () => {
    if (!(f.id in faellesState.columnWidths)) return;
    delete faellesState.columnWidths[f.id];
    faellesApplyColumnWidths(table);
    faellesSaveColumnWidths();
  });
  return grip;
}

let faellesColumnWidthsInFlight = null;
async function faellesSaveColumnWidths() {
  if (faellesColumnWidthsInFlight) await faellesColumnWidthsInFlight;
  faellesSavesPending++;
  const promise = faellesApi('faelles_save_column_widths', { columnWidths: { ...faellesState.columnWidths } });
  faellesColumnWidthsInFlight = promise;
  const result = await promise;
  faellesColumnWidthsInFlight = null;
  faellesSavesPending--;
  if (!result.ok && result.message) siteShowToast(result.message);
}

function faellesRenderRow(row, columns, canManage) {
  const tr = el('tr');

  for (const f of FAELLES_FIELDS) {
    const td = el('td', `faelles-col-field faelles-col-${f.id}`);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'site-inline-field';
    input.value = row.answers[f.id] || '';
    if (f.required) input.placeholder = 'Påkrævet';
    input.addEventListener('blur', () => {
      const value = input.value;
      if (row.answers[f.id] === value && row.id !== null) return;
      row.answers[f.id] = value;
      faellesCommitRow(row, tr);
    });
    // Truncated by CSS (Madforbehold's max-width, or a boss-dragged width)
    // — show the full text in a tooltip only while actually overflowing,
    // and never while the field is focused for editing.
    input.addEventListener('mouseenter', () => {
      if (document.activeElement === input) return;
      if (input.scrollWidth > input.clientWidth && input.value) faellesShowFieldTooltip(input, input.value);
    });
    input.addEventListener('mouseleave', faellesHideFieldTooltip);
    input.addEventListener('focus', faellesHideFieldTooltip);
    td.appendChild(input);
    tr.appendChild(td);
  }

  for (const col of columns) {
    const td = el('td', 'faelles-col-day');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = faellesIsDayChecked(row, col);
    cb.dataset.dayId = col.id;
    faellesApplyDayLock(cb, col);
    cb.addEventListener('change', () => {
      // The day may have closed since the sheet was drawn.
      if (!faellesCanEditDay(col)) {
        cb.checked = !cb.checked;
        faellesApplyDayLock(cb, col);
        siteShowToast('Dagen er lukket for tilmelding');
        return;
      }
      const isDefault = cb.checked === faellesDayDefault(row, col);
      if (!row.dayOverrides) row.dayOverrides = {};
      // A merged date's other ids may still carry an old override; the
      // column's own id is the only one that should remain.
      for (const id of col.ids || [col.id]) delete row.dayOverrides[id];
      if (!isDefault) row.dayOverrides[col.id] = cb.checked;
      faellesCommitRow(row, tr);
    });
    td.appendChild(cb);
    tr.appendChild(td);
  }

  if (canManage) {
    tr.appendChild(el('td')); // filler under the header's "+" add-date column
    const removeTd = el('td');
    const removeBtn = el('button', 'site-icon-btn site-icon-btn-danger faelles-remove-btn', '✕');
    removeBtn.type = 'button';
    removeBtn.title = 'Fjern række';
    removeBtn.addEventListener('click', () => faellesDeleteRow(row, tr));
    removeTd.appendChild(removeBtn);
    tr.appendChild(removeTd);
  }

  return tr;
}

// Row saves started but not yet answered — drives the beforeunload guard
// and the stale-page banner's "gem først" (see Init).
let faellesSavesPending = 0;

// Commits the row's current in-memory answers/days to the server. A brand
// new (id === null) row with an empty Navn is a no-op — an abandoned "+"
// click must leave nothing behind server-side. Commits on the same row
// run strictly one after another on the row._inFlight chain — without
// this, blurring two fields on the same still-unsaved row in quick
// succession could fire two concurrent "create" requests and produce a
// duplicate row. Each request is built when its turn comes, so it carries
// every edit made so far, and row._editSeq tells a reply apart from edits
// made while it was in flight: only a reply to the latest edit may
// replace the row's answers/days (an older one would wipe the newer
// edits, which the next queued commit is about to send).
function faellesCommitRow(row, tr) {
  if (row.id === null && !faellesRowHasContent(row)) return;
  row._editSeq = (row._editSeq || 0) + 1;
  faellesSavesPending++;
  const run = () => faellesSendRow(row, tr).finally(() => { faellesSavesPending--; });
  row._inFlight = (row._inFlight || Promise.resolve()).then(run, run);
}

async function faellesSendRow(row, tr) {
  const seq = row._editSeq;
  if (row._sentSeq === seq) return; // an earlier queued commit already sent these edits
  row._sentSeq = seq;
  const body = { answers: row.answers, dayOverrides: row.dayOverrides || {} };
  if (row.id !== null) body.rowId = row.id;
  const result = await faellesApi('faelles_upsert_row', body);
  const errorBox = document.querySelector('.faelles-error');
  if (!result.ok) {
    row._sentSeq = null; // let a later commit retry these edits
    const message = /day_closed/.test(result.message || '')
      ? 'Dagen er lukket for tilmelding. Genindlæs siden.'
      : result.message;
    if (errorBox && message) errorBox.textContent = message;
    return;
  }
  if (errorBox) errorBox.textContent = '';
  const wasNew = row.id === null;
  row.id = result.data.row.id;
  row.createdAt = result.data.row.createdAt;
  row.attendanceMode = result.data.row.attendanceMode;
  if (row._editSeq === seq) {
    row.answers = result.data.row.answers;
    row.dayOverrides = faellesNormalizeRows([result.data.row])[0].dayOverrides;
  }
  if (wasNew) faellesState.rows.push(row);
  faellesRefreshSummary(tr);
}

function faellesDeleteRow(row, tr) {
  if (row.id === null) {
    tr.remove();
    return;
  }
  faellesOpenDeleteRowConfirm(row, tr);
}

// Styled "Er du sikker?" overlay, replacing the native confirm() dialog —
// mirrors calendar.js's openDeleteConfirm/manus.js's openManuscriptDeleteConfirm.
function faellesOpenDeleteRowConfirm(row, tr) {
  const title = row.answers.navn ? `Slet "${row.answers.navn}"?` : 'Slet denne række?';
  const { modal, form, error, actions, close } = siteOpenEditModal(title);
  modal.classList.add('site-confirm-modal');

  const info = document.createElement('p');
  info.className = 'site-confirm-sub';
  info.textContent = 'Dette kan ikke fortrydes.';
  form.appendChild(info);

  const cancelBtn = faellesPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);
  const confirmBtn = faellesPillBtn('Slet', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await faellesApi('faelles_delete_row', { rowId: row.id });
    if (!result.ok) {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
      return;
    }
    faellesState.rows = faellesState.rows.filter((r) => r !== row);
    faellesRefreshSummary(tr);
    tr.remove();
    close();
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// Re-renders just the summary tbody + the "N tilmeldte" count, without
// touching the rest of the table (so in-progress edits elsewhere in the
// grid never lose focus/state).
function faellesRefreshSummary(tr) {
  const table = tr.closest('table');
  const root = tr.closest('#faelles-root');
  if (root) {
    const countEl = root.querySelector('.faelles-count');
    if (countEl) countEl.textContent = `${faellesState.rows.length} tilmeldt${faellesState.rows.length === 1 ? '' : 'e'}`;
  }
  if (!table) return;
  const canManage = typeof siteHasLevel === 'function' && siteHasLevel('boss');
  const oldSummary = table.querySelector('tbody.faelles-summary');
  const newSummary = faellesBuildSummaryBody(faellesRehearsalColumns(), canManage);
  if (oldSummary) oldSummary.replaceWith(newSummary);
  else table.appendChild(newSummary);
}

// Computed client-side from faellesState.rows — no server round-trip.
function faellesBuildSummaryBody(columns, canManage) {
  const tbody = el('tbody', 'faelles-summary');
  const trailingCols = canManage ? 2 : 0; // add-date filler + remove-column filler

  const countRow = el('tr');
  const countLabel = el('th');
  countLabel.appendChild(el('div', 'faelles-clip', 'Samlet antal i dag'));
  countRow.appendChild(countLabel);
  countRow.appendChild(el('td')); // spans the Madforbehold column
  for (const col of columns) {
    const count = faellesState.rows.filter((r) => faellesIsDayChecked(r, col)).length;
    countRow.appendChild(el('td', '', String(count)));
  }
  for (let i = 0; i < trailingCols; i++) countRow.appendChild(el('td'));
  tbody.appendChild(countRow);

  const prefRow = el('tr');
  const prefLabel = el('th');
  prefLabel.appendChild(el('div', 'faelles-clip', 'Madforbehold'));
  prefRow.appendChild(prefLabel);
  prefRow.appendChild(el('td'));
  for (const col of columns) {
    const attendees = faellesState.rows.filter((r) => faellesIsDayChecked(r, col));
    const withPrefsRows = attendees.filter((r) => (r.answers.madforbehold || '').trim() !== '');
    const cell = el('td', 'faelles-summary-prefs');
    const btn = el('button', 'faelles-prefs-btn', attendees.length ? `ⓘ ${withPrefsRows.length}` : '-');
    btn.type = 'button';
    btn.title = 'Se madforbehold for denne dag';
    btn.disabled = attendees.length === 0;
    btn.addEventListener('click', () => faellesOpenPreferencesModal(col, withPrefsRows));
    cell.appendChild(btn);
    prefRow.appendChild(cell);
  }
  for (let i = 0; i < trailingCols; i++) prefRow.appendChild(el('td'));
  tbody.appendChild(prefRow);

  return tbody;
}

// Lists only the attendees who actually stated a Madforbehold for one day
// (a blank field is skipped, not shown as "–") — the summary row itself
// only shows a small "ⓘ N" affordance, not the text directly, per the
// site's preference for keeping the grid itself compact.
function faellesOpenPreferencesModal(col, attendees) {
  const { modal, form, actions, close } = siteOpenModalWithClose(`Madforbehold (${col.label})`);
  modal.classList.add('faelles-prefs-modal');

  if (attendees.length === 0) {
    form.appendChild(el('p', 'faelles-summary-note', 'Ingen har angivet madforbehold denne dag.'));
  } else {
    const list = el('ul', 'faelles-prefs-list');
    for (const row of attendees) {
      const li = document.createElement('li');
      li.appendChild(el('span', 'faelles-prefs-name', row.answers.navn || '(uden navn)'));
      li.appendChild(el('span', 'faelles-prefs-value', row.answers.madforbehold.trim()));
      list.appendChild(li);
    }
    form.appendChild(list);
  }

  const closeBtn = faellesPillBtn('Luk');
  closeBtn.addEventListener('click', close);
  actions.appendChild(closeBtn);
}

// The current production year, for the connect modal's Revy filter's
// default selection — duplicates forms.js's own formsCurrentProductionYear
// (that file isn't loaded here, per the site's per-feature-duplication
// convention). Needs config-data.js loaded on this page purely for this.
function faellesCurrentProductionYear() {
  const folder = (typeof CONFIG_DATA !== 'undefined' && CONFIG_DATA.currentProductionFolder) || '';
  const m = folder.match(/\d{4}/);
  return m ? parseInt(m[0], 10) : new Date().getFullYear();
}

// A form's own Revy year, falling back to the current production year for
// a form saved before productionYear existed — mirrors forms.js's own
// Oversigt year-filter fallback.
function faellesFormYear(f, currentYear) {
  return f.productionYear != null ? f.productionYear : currentYear;
}

// ── Boss: connect the sheet to a Formularer form (from the Boss Box) ──
// Pick a form (e.g. "Tilmelding 2026"), then which of its fields answers
// Navn and which answers Madforbehold. Reuses Forms' own boss-level
// actions directly (forms_admin_list/forms_admin_read) rather than adding
// a dedicated server endpoint for listing/reading — the shared password/
// level model doesn't care which page a request came from. Once saved,
// the server immediately syncs every existing response, and every future
// faelles_read keeps syncing new ones automatically (see faelles_read/
// faelles_sync_connection in update-data.php) — no manual re-import step.
async function faellesOpenConnectModal(root) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Forbind til formular');
  modal.classList.add('faelles-connect-modal');

  // The connect button itself only ever says "Forbind"/"Forbundet" now (see
  // faellesRender above) — the connected form's own (possibly long) title
  // shows here instead, right under the modal's title.
  const currentConnection = faellesState.connection;
  if (currentConnection) {
    form.appendChild(el('p', 'faelles-connect-current',
      `Forbundet til: ${currentConnection.formTitle || 'formular'}`));
  }

  const status = el('p', 'faelles-summary-note', 'Indlæser formularer…');
  form.appendChild(status);

  const listResult = await faellesApi('forms_admin_list', {});
  status.remove();
  if (!listResult.ok) {
    error.textContent = listResult.message || 'Kunne ikke hente formularer.';
    return;
  }
  // Forms with Synlighed "Koordinatorer" can only be connected by an admin
  // (the server refuses too): the sheet would show answers a boss can't see.
  const forms = (listResult.data.forms || []).filter((f) => f.visibility !== 'admin' || siteHasLevel('admin'));
  if (forms.length === 0) {
    form.appendChild(el('p', 'faelles-summary-note', 'Ingen formularer fundet.'));
    return;
  }

  const currentYear = faellesCurrentProductionYear();
  const connectedForm = currentConnection ? forms.find((f) => f.id === currentConnection.formId) : null;
  // Revy filter defaults to the current production year — unless a form is
  // already connected, in which case it defaults to *that* form's own Revy
  // year instead, so the connected form is always the one shown selected
  // when the modal opens (even if it belongs to an older Revy).
  const initialYear = connectedForm ? faellesFormYear(connectedForm, currentYear) : currentYear;
  const years = Array.from(new Set([
    currentYear,
    ...(connectedForm ? [faellesFormYear(connectedForm, currentYear)] : []),
    ...forms.map((f) => faellesFormYear(f, currentYear)),
  ])).sort((a, b) => b - a);
  const yearOptions = years.map((y) => ({ value: String(y), label: String(y) }));

  const formOptions = [];
  function formsForYear(year) {
    return forms.filter((f) => faellesFormYear(f, currentYear) === year);
  }
  function buildFormOption(f) {
    return { value: f.id, label: `${f.title || '(uden titel)'}\n(${f.responseCount} svar)` };
  }

  const initialFormsForYear = formsForYear(initialYear);
  for (const f of initialFormsForYear) formOptions.push(buildFormOption(f));
  const initialFormId = (connectedForm && initialFormsForYear.some((f) => f.id === connectedForm.id))
    ? connectedForm.id : (initialFormsForYear[0] ? initialFormsForYear[0].id : null);

  const formPicker = siteCreateDropdownField(formOptions, initialFormId);
  const yearPicker = siteCreateDropdownField(yearOptions, String(initialYear));

  const topRow = el('div', 'edit-field-row');
  topRow.appendChild(siteEditField('Formular', formPicker));
  topRow.appendChild(siteEditField('Revy', yearPicker));
  form.appendChild(topRow);

  const fieldsContainer = el('div');
  form.appendChild(fieldsContainer);

  let currentFormId = null;
  let navnPicker = null;
  let madforboholdPicker = null;

  async function loadFormFields(formId) {
    currentFormId = formId;
    navnPicker = null;
    madforboholdPicker = null;
    fieldsContainer.replaceChildren();
    if (!formId) {
      fieldsContainer.appendChild(el('p', 'faelles-summary-note', 'Ingen formularer for denne revy.'));
      return;
    }
    fieldsContainer.appendChild(el('p', 'faelles-summary-note', 'Indlæser felter…'));
    const readResult = await faellesApi('forms_admin_read', { formId });
    fieldsContainer.replaceChildren();
    if (!readResult.ok) {
      error.textContent = readResult.message || 'Kunne ikke hente formularen.';
      return;
    }
    const fieldOpts = faellesFormFieldOptions(readResult.data.definition);
    if (fieldOpts.length === 0) {
      fieldsContainer.appendChild(el('p', 'faelles-summary-note', 'Formularen har ingen felter at vælge imellem.'));
      return;
    }
    const sameAsConnected = currentConnection && currentConnection.formId === formId;
    const initialNavn = (sameAsConnected && fieldOpts.some((o) => o.value === currentConnection.navnFieldId))
      ? currentConnection.navnFieldId : fieldOpts[0].value;
    const initialMad = (sameAsConnected && fieldOpts.some((o) => o.value === currentConnection.madforboholdFieldId))
      ? currentConnection.madforboholdFieldId : fieldOpts[0].value;
    navnPicker = siteCreateDropdownField(fieldOpts, initialNavn);
    madforboholdPicker = siteCreateDropdownField(fieldOpts, initialMad);
    fieldsContainer.appendChild(siteEditField('Navn-felt', navnPicker));
    fieldsContainer.appendChild(siteEditField('Madforbehold-felt', madforboholdPicker));
    fieldsContainer.appendChild(el('p', 'faelles-summary-note',
      'Alle nuværende og fremtidige svar bliver automatisk tilføjet arket.'));
  }

  formPicker.addEventListener('change', () => loadFormFields(formPicker.value));
  yearPicker.addEventListener('change', () => {
    const yearForms = formsForYear(parseInt(yearPicker.value, 10));
    formOptions.length = 0;
    for (const f of yearForms) formOptions.push(buildFormOption(f));
    const nextFormId = yearForms[0] ? yearForms[0].id : null;
    formPicker.value = nextFormId;
    loadFormFields(nextFormId);
  });
  await loadFormFields(initialFormId);

  if (currentConnection) {
    const disconnectBtn = faellesPillBtn('Fjern', 'site-btn-danger');
    disconnectBtn.addEventListener('click', () => faellesOpenDisconnectConfirm(root, close));
    actions.appendChild(disconnectBtn);
  }

  const connectBtn = faellesPillBtn('Forbind', 'site-btn-success');
  connectBtn.addEventListener('click', async () => {
    if (!currentFormId || !navnPicker || !madforboholdPicker) return;
    const formTitle = (forms.find((f) => f.id === currentFormId) || {}).title || '';
    connectBtn.disabled = true;
    error.textContent = '';
    const result = await faellesApi('faelles_save_connection', {
      formId: currentFormId,
      navnFieldId: navnPicker.value,
      madforboholdFieldId: madforboholdPicker.value,
      formTitle,
    });
    connectBtn.disabled = false;
    if (!result.ok) {
      error.textContent = result.message || 'Kunne ikke forbinde.';
      return;
    }
    faellesState.connection = result.data.connection;
    faellesState.rows = faellesNormalizeRows(result.data.rows || []);
    close();
    faellesRender(root);
  });
  actions.appendChild(connectBtn);
}

// Styled "Er du sikker?" confirm for disconnecting a form, replacing a
// native confirm() (a plain browser dialog reads as broken next to the
// rest of the site's own styled modals) — stacks on top of the already-open
// connect modal, same nested-overlay pattern as budget.js's
// openExpenseDeleteConfirm(root, exp, payload, closeParent).
function faellesOpenDisconnectConfirm(root, closeParent) {
  const { modal, form, error, actions, close } = siteOpenEditModal('');
  modal.classList.add('site-confirm-modal');
  const heading = modal.querySelector('h2');
  if (heading) heading.remove();

  const info = document.createElement('p');
  info.className = 'site-confirm-text';
  info.textContent = 'Fjern forbindelsen?';
  form.appendChild(info);

  const note = document.createElement('p');
  note.className = 'site-confirm-sub';
  note.textContent = 'Rækker der er hentet ind, bliver ikke slettet.';
  form.appendChild(note);

  const cancelBtn = faellesPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);
  const confirmBtn = faellesPillBtn('Fjern', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await faellesApi('faelles_save_connection', { formId: null });
    if (!result.ok) {
      confirmBtn.disabled = false;
      error.textContent = result.message || 'Kunne ikke fjerne forbindelsen.';
      return;
    }
    faellesState.connection = null;
    faellesState.rows = faellesNormalizeRows(result.data.rows || []);
    close();
    closeParent();
    faellesRender(root);
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// A form's fields can live either directly on the definition or inside its
// sections (see forms_submit's own identical merge server-side) — flatten
// both so every real question is offered, regardless of layout.
function faellesFormFieldOptions(definition) {
  const fields = (definition.fields || []).concat(
    (definition.sections || []).flatMap((s) => s.fields || [])
  );
  return fields
    .filter((f) => f && f.id && f.label)
    .map((f) => ({ value: f.id, label: f.label }));
}

// ── Boss: quick-add a Fællesspisning-only day column ─────────
// Stored on this page's own private document (faelles_add_day) — never
// written to the public `calendar` resource, so this does NOT create a
// Kalender event. No category field either (that's a Kalender-only
// concept with no meaning for a sheet-private day).
async function faellesOpenQuickAddDateModal(root) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Tilføj dato');
  modal.classList.add('faelles-quickdate-modal');

  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.placeholder = 'Fx Øvedag';
  form.appendChild(siteEditField('Titel', titleInput));

  const dateInput = siteCreateDateField('');
  form.appendChild(siteEditField('Dato', dateInput));

  const saveBtn = faellesPillBtn('Tilføj', 'site-btn-success');
  saveBtn.addEventListener('click', async () => {
    const title = titleInput.value.trim();
    const date = dateInput.value;
    if (!title || !date) {
      error.textContent = 'Udfyld både titel og dato.';
      return;
    }
    // One meal a day: a date already on the sheet would just merge into it.
    if (faellesRehearsalColumns().some((c) => c.date === date)) {
      error.textContent = 'Den dato er allerede på arket.';
      return;
    }

    saveBtn.disabled = true;
    error.textContent = '';
    const result = await faellesApi('faelles_add_day', { title, date });
    saveBtn.disabled = false;
    if (!result.ok) {
      if (result.message) error.textContent = result.message;
      return;
    }
    faellesState.extraDays = result.data.extraDays;
    close();
    faellesRender(root);
  });

  actions.appendChild(saveBtn);
  titleInput.focus();
}

// Styled "Er du sikker?" overlay for removing a day column from the
// sheet — every column is removable this way, but what "removable" means
// depends on where it came from: an extra (Fællesspisning-only) column is
// deleted outright (faelles_delete_day, nothing else references it),
// while a real calendar-sourced column is only *hidden* from this sheet
// (faelles_hide_day adds its id to faellesState.hiddenDays) — the actual
// data/calendar.json event, and Kalender's own display of it, are left
// completely untouched. Either way, any row's `days` entry referencing
// the removed id is left alone server-side, same as a deleted row.
function faellesOpenDeleteDayConfirm(col, root) {
  const { modal, form, error, actions, close } = siteOpenEditModal('');
  modal.classList.add('site-confirm-modal');
  const heading = modal.querySelector('h2');
  if (heading) heading.remove();

  const info = document.createElement('p');
  info.className = 'site-confirm-text';
  info.textContent = col.extra
    ? `Fjern datoen "${col.title || col.label}"?`
    : `Fjern "${col.title || col.label}" fra arket?`;
  form.appendChild(info);

  // Only a calendar-sourced column can be "removed" without actually
  // deleting anything (faelles_hide_day just hides it from this sheet) —
  // an extra column is genuinely deleted, so no such disclaimer applies.
  const calendarParts = (col.parts || [col]).filter((p) => !p.extra).length;
  if (calendarParts) {
    const note = document.createElement('p');
    note.className = 'site-confirm-sub';
    note.textContent = calendarParts === 1
      ? 'Begivenheden i Kalenderen bliver ikke slettet.'
      : 'Begivenhederne i Kalenderen bliver ikke slettet.';
    form.appendChild(note);
  }

  const cancelBtn = faellesPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);
  const confirmBtn = faellesPillBtn('Fjern', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    // A merged date is removed source by source (every action is idempotent,
    // so a retry after a partial failure is safe).
    for (const part of col.parts || [col]) {
      const action = part.extra ? 'faelles_delete_day' : 'faelles_hide_day';
      const result = await faellesApi(action, { dayId: part.id });
      if (!result.ok) {
        confirmBtn.disabled = false;
        if (result.message) error.textContent = result.message;
        faellesRender(root);
        return;
      }
      if (part.extra) faellesState.extraDays = result.data.extraDays;
      else faellesState.hiddenDays = result.data.hiddenDays;
    }
    close();
    faellesRender(root);
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// ── Init ─────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('faelles-root');
  if (!root) return;
  if (typeof siteRegisterUnsavedCheck === 'function') siteRegisterUnsavedCheck(() => faellesSavesPending > 0);
  window.addEventListener('beforeunload', (e) => {
    if (!faellesSavesPending) return;
    e.preventDefault();
    e.returnValue = '';
  });
  // The sheet scrolls with the page, so a field tooltip goes with any scroll.
  window.addEventListener('scroll', faellesHideFieldTooltip, { passive: true });
  // The page gate (site.js) already hides <main> below revyst level.
  if (typeof siteHasLevel === 'function' && siteHasLevel('revyst')) {
    faellesLoad(root);
    setInterval(faellesRefreshDayLocks, 30 * 1000);
  } else if (typeof siteHasLevel === 'function' && siteHasLevel('satyr')) {
    faellesLoadSummary(root);
  }
});
