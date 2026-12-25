/* =========================================================
   Matematikrevyen – Shared helpers for the data-driven pages
   (forside, kalender, arkiv, budget).

   Loaded AFTER site.js (uses SITE_API_ENDPOINT/getSiteAuth) and
   only on pages that need it — schedule.html/manus.html keep
   their own save flow in import.js untouched.

   Rendering rule for the pages using these helpers: build DOM
   via createElement/textContent only — never innerHTML — so no
   HTML escaping is ever needed (escHtml lives in schedule.js
   and is not loaded here).
   ========================================================= */

'use strict';

// ── Danish dates ─────────────────────────────────────────────
const DA_MONTHS = ['januar', 'februar', 'marts', 'april', 'maj', 'juni',
  'juli', 'august', 'september', 'oktober', 'november', 'december'];
// Monday-first (Danish convention); convert JS getDay() with (d + 6) % 7.
const DA_WEEKDAYS_SHORT = ['man', 'tir', 'ons', 'tor', 'fre', 'lør', 'søn'];
const DA_WEEKDAYS_LONG = ['mandag', 'tirsdag', 'onsdag', 'torsdag', 'fredag', 'lørdag', 'søndag'];

// Always construct from parts — new Date('YYYY-MM-DD') parses as UTC
// midnight and can shift a day in local time.
function parseIsoDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function formatDaDate(iso) {
  const d = parseIsoDate(iso);
  return `${d.getDate()}. ${DA_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

function formatDaDateShort(iso) {
  const d = parseIsoDate(iso);
  return `${DA_WEEKDAYS_SHORT[(d.getDay() + 6) % 7]} ${d.getDate()}. ${DA_MONTHS[d.getMonth()]}`;
}

// The same two with a three-letter month ("1. okt 2026", "tor 1. okt"), for
// a pair of date fields that has to stay on one line on a phone.
function formatDaDateCompact(iso) {
  const d = parseIsoDate(iso);
  return `${d.getDate()}. ${DA_MONTHS[d.getMonth()].slice(0, 3)} ${d.getFullYear()}`;
}

function formatDaDateShortCompact(iso) {
  const d = parseIsoDate(iso);
  return `${DA_WEEKDAYS_SHORT[(d.getDay() + 6) % 7]} ${d.getDate()}. ${DA_MONTHS[d.getMonth()].slice(0, 3)}`;
}

function todayIso() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function nowIso() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${todayIso()}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// Like parseIsoDate but also reads an optional THH:MM(:SS) suffix — still
// always constructs from parts, never `new Date(isoString)`, for the same
// UTC-shift reason. Tolerates a bare date-only string (time defaults to 0).
function parseIsoDateTime(iso) {
  const [datePart, timePart] = iso.split('T');
  const [y, m, d] = datePart.split('-').map(Number);
  const [h, mi, s] = (timePart || '0:0:0').split(':').map(Number);
  return new Date(y, m - 1, d, h || 0, mi || 0, s || 0);
}

function formatDaDateTime(iso) {
  const d = parseIsoDateTime(iso);
  const pad = n => String(n).padStart(2, '0');
  const datePart = iso.split('T')[0];
  return `${formatDaDate(datePart)} kl. ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Like formatDaDateTime, but tolerates a bare date (no `T` suffix) instead
// of defaulting the missing time to midnight — for a field like Formularer's
// deadline, where a time is optional and "kl. 00:00" would misread as a
// real deadline time rather than "no time set".
function formatDaDateMaybeTime(iso) {
  return iso.includes('T') ? formatDaDateTime(iso) : formatDaDate(iso);
}

// ── Toast (brief bottom-of-page confirmation) ─────────────────
let siteToastEl = null;
let siteToastTimer = null;

function siteShowToast(message) {
  if (siteToastTimer) clearTimeout(siteToastTimer);
  if (!siteToastEl) {
    siteToastEl = document.createElement('div');
    siteToastEl.className = 'site-toast';
    document.body.appendChild(siteToastEl);
  }
  siteToastEl.textContent = message;
  // Force a reflow so re-triggering the class while already visible
  // still restarts the transition instead of being a no-op.
  siteToastEl.classList.remove('site-toast-visible');
  void siteToastEl.offsetWidth;
  siteToastEl.classList.add('site-toast-visible');
  siteToastTimer = setTimeout(() => {
    siteToastEl.classList.remove('site-toast-visible');
  }, 3500);
}

// ── Global save ──────────────────────────────────────────────
// Mirrors import.js's applyImport save flow (same endpoint, same
// error mapping, same sessionStorage-cached prompt fallback and
// key, so a file:// admin is only prompted once per tab across
// the manus tool and these pages).
const SITE_UTILS_PIN_KEY = 'matrevy-manus-pin';

function siteUtilsGetCachedPin() {
  try { return sessionStorage.getItem(SITE_UTILS_PIN_KEY) || ''; } catch (e) { return ''; }
}

function siteUtilsSetCachedPin(pin) {
  try { sessionStorage.setItem(SITE_UTILS_PIN_KEY, pin); } catch (e) { /* ignore */ }
}

// Returns { password, fromLogin } or null if the user cancelled the
// password prompt — shared by siteSaveResource/siteUploadFile/siteDeleteFile
// so the prompt/cache dance only lives in one place.
function siteResolvePassword() {
  const siteAuth = (typeof getSiteAuth === 'function') ? getSiteAuth() : null;
  // revyst's password never passes a boss/admin-level save, so only trust a
  // stored login at boss level or above; revyst (and file://'s synthetic
  // admin) still hit the cache/prompt fallback below.
  const fromLogin = siteAuth && (siteAuth.level === 'boss' || siteAuth.level === 'admin') && siteAuth.password;
  let password = fromLogin ? siteAuth.password : siteUtilsGetCachedPin();
  if (!password) {
    password = (prompt('Indtast boss- eller admin-adgangskoden for at gemme ændringer globalt:') || '').trim();
    if (!password) return null;
  }
  return { password, fromLogin };
}

// Returns { ok: true, data } (data = the server's reply) or { ok: false,
// message } — message is '' when the user cancelled the password prompt
// (silent no-op).
async function siteSaveResource(resource, payload) {
  const resolved = siteResolvePassword();
  if (!resolved) return { ok: false, message: '' };
  const { password, fromLogin } = resolved;

  let res;
  try {
    res = await fetch(SITE_API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'save', password, resource, payload }),
    });
  } catch (e) {
    return { ok: false, message: 'Kunne ikke oprette forbindelse til serveren. Tjek din internetforbindelse.' };
  }

  if (res.status === 401 || res.status === 403) {
    siteUtilsSetCachedPin('');
    return { ok: false, message: 'Forkert eller utilstrækkelig adgangskode. Log ind med tilstrækkelig adgang og prøv igen.' };
  }
  if (res.status === 409) {
    let detail = '';
    try { detail = (await res.clone().json()).error || ''; } catch (e) { /* not JSON */ }
    // config: a Boss Box toggle can't be turned on while no revy is active.
    if (detail === 'no_production') {
      return { ok: false, message: 'Der er ingen aktiv revy. Start en ny revy i Koordinator først.' };
    }
    // conflict: lets a caller that merges (Manus) re-read and retry.
    return { ok: false, conflict: true, message: 'En anden har lige gemt ændringer. Genindlæs siden og prøv igen.' };
  }
  if (!res.ok) {
    return { ok: false, message: 'Kunne ikke gemme ændringer (serverfejl). Prøv igen senere.' };
  }

  // Require a real {ok:true} JSON body — a PHP fatal error (or a WAF
  // challenge page) can come back as HTTP 200 with an HTML body, and must
  // NOT be mistaken for success (see budgetApi/manusApi, which already
  // guard against this).
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!data || data.ok !== true) {
    return { ok: false, message: 'Uventet svar fra serveren. Prøv igen senere.' };
  }

  if (!fromLogin) siteUtilsSetCachedPin(password);
  return { ok: true, data };
}

// ── Saving one change to a shared list (Kalender, Posts, Wiki) ──
// These resources are saved as a full array, so building that array from
// the data the page loaded would silently drop anything others saved since
// (a tab open all day erasing the afternoon's new events). Instead:
// read the live file (resource_read) → `update(liveList)` applies just this
// one change → save with that read's sha as `baseSha`; if someone saved in
// between (409 `stale`), read and apply again. `update` may be async and
// returns the next array, a string (an error message to show, nothing is
// saved) or null (cancelled, silent). Resolves to {ok:true, list} (the
// saved array, for the page's override shadow) or {ok:false, message}.
const SITE_LIST_SAVE_ATTEMPTS = 3;

async function siteReadResource(resource) {
  const resolved = siteResolvePassword();
  if (!resolved) return { ok: false, message: '' };
  const { password, fromLogin } = resolved;
  let res;
  try {
    res = await fetch(SITE_API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resource_read', password, resource }),
    });
  } catch (e) {
    return { ok: false, message: 'Kunne ikke oprette forbindelse til serveren. Tjek din internetforbindelse.' };
  }
  if (res.status === 401 || res.status === 403) {
    siteUtilsSetCachedPin('');
    return { ok: false, message: 'Forkert eller utilstrækkelig adgangskode. Log ind med tilstrækkelig adgang og prøv igen.' };
  }
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok || !data || data.ok !== true) {
    return { ok: false, message: 'Kunne ikke hente de nyeste data fra serveren. Prøv igen senere.' };
  }
  if (!fromLogin) siteUtilsSetCachedPin(password);
  return { ok: true, data: data.data, sha: data.sha };
}

async function siteSaveListResource(resource, listKey, update) {
  for (let attempt = 1; ; attempt++) {
    const read = await siteReadResource(resource);
    if (!read.ok) return read;
    const live = Array.isArray(read.data[listKey]) ? read.data[listKey] : [];
    const next = await update(live.slice());
    if (next === null) return { ok: false, message: '' };
    if (typeof next === 'string') return { ok: false, message: next };
    const result = await siteSaveResource(resource, { [listKey]: next, baseSha: read.sha });
    if (result.ok) return { ok: true, list: next };
    if (!result.conflict || attempt >= SITE_LIST_SAVE_ATTEMPTS) return result;
  }
}

// Shared request logic for the file-upload/delete actions — same error
// mapping as siteSaveResource, plus a 413 (too-large) case.
async function siteFileAction(action, extraBody) {
  const resolved = siteResolvePassword();
  if (!resolved) return { ok: false, message: '' };
  const { password, fromLogin } = resolved;

  let res;
  try {
    res = await fetch(SITE_API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, password, ...extraBody }),
    });
  } catch (e) {
    return { ok: false, message: 'Kunne ikke oprette forbindelse til serveren. Tjek din internetforbindelse.' };
  }

  if (res.status === 401 || res.status === 403) {
    siteUtilsSetCachedPin('');
    return { ok: false, message: 'Forkert eller utilstrækkelig adgangskode. Log ind som admin og prøv igen.' };
  }
  if (res.status === 409) {
    return { ok: false, message: 'En anden har lige gemt en fil med samme navn. Prøv igen.' };
  }
  if (res.status === 413) {
    return { ok: false, message: 'Filen er for stor. Maks. 5 MB.' };
  }
  if (!res.ok) {
    return { ok: false, message: 'Kunne ikke gemme filen (serverfejl). Prøv igen senere.' };
  }

  // Same WAF/HTML-200 guard as siteSaveResource — never trust a bare 2xx.
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!data || data.ok !== true) {
    return { ok: false, message: 'Uventet svar fra serveren. Prøv igen senere.' };
  }

  if (!fromLogin) siteUtilsSetCachedPin(password);
  return { ok: true };
}

// contentBase64 is raw base64 (no "data:...;base64," prefix).
function siteUploadFile(path, contentBase64) {
  return siteFileAction('upload', { path, contentBase64 });
}

function siteDeleteFile(path) {
  return siteFileAction('delete', { path });
}

// ── Auto-save ────────────────────────────────────────────────
// Debounced, serialized auto-save for an editor that keeps a local draft
// (Gantt, Revyugen, Masterplan, Lokalebooking). `save()` builds its payload
// from the *current* draft and returns { ok, message } (siteSaveResource's
// shape); it must not re-render (that would steal focus mid-typing).
// At most one save is in flight; a change made meanwhile triggers exactly
// one more save once it lands. A failure is not retried in a loop — the
// next change (schedule) or a flush() tries again. `onStatus(state,
// message)` gets 'saving' (pending or in flight) | 'saved' | 'error'
// (message '' = the password prompt was cancelled).
const siteAutosavers = new Set();

function siteCreateAutosave({ save, onStatus, delayMs = 1000 }) {
  let timer = null;
  let inFlight = null; // Promise of the running save, or null
  let again = false;   // a change arrived while a save was in flight
  let lastResult = { ok: true, message: '' };

  function status(state, message) {
    if (onStatus) onStatus(state, message || '');
  }

  async function run() {
    timer = null;
    if (inFlight) { again = true; return inFlight; }
    status('saving');
    inFlight = (async () => {
      let result;
      try { result = await save(); } catch (e) { result = { ok: false, message: 'Kunne ikke gemme.' }; }
      return result;
    })();
    lastResult = await inFlight;
    inFlight = null;
    if (again) {
      again = false;
      return run();
    }
    status(lastResult.ok ? 'saved' : 'error', lastResult.message);
    return lastResult;
  }

  const saver = {
    schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, delayMs);
      status('saving'); // "Gemmer…" from the first keystroke, not only once the request starts
    },
    // Saves right away if a change is pending or the last save failed;
    // resolves with the outcome (the last result when there was nothing to
    // do).
    async flush() {
      if (timer) { clearTimeout(timer); return run(); }
      if (inFlight) {
        // run() may chain an `again` save after this one — wait for it too.
        while (inFlight) await inFlight;
        if (timer) { clearTimeout(timer); return run(); }
        return lastResult;
      }
      return lastResult.ok ? lastResult : run();
    },
    isBusy() {
      return Boolean(timer || inFlight);
    },
    // Busy, or the last save failed — the draft has changes not on the server.
    hasUnsaved() {
      return Boolean(timer || inFlight || !lastResult.ok);
    },
  };
  siteAutosavers.add(saver);
  return saver;
}

// The stale-page banner (site.js) says "gem først" while one is pending.
siteRegisterUnsavedCheck(() => [...siteAutosavers].some((saver) => saver.hasUnsaved()));

// Unsaved changes still waiting for (or in) a save → let the browser ask
// before leaving the page.
window.addEventListener('beforeunload', (e) => {
  for (const saver of siteAutosavers) {
    if (saver.hasUnsaved()) {
      e.preventDefault();
      e.returnValue = '';
      return;
    }
  }
});

// ── Local draft backup ─────────────────────────────────────────────
// A copy of a Gem page's unsaved draft in localStorage, so a closed tab,
// crashed browser or locked phone doesn't lose it: the page writes it while
// the draft is dirty, clears it once clean, and on load offers a found one
// back ("Gendan / Kassér"). Stored as {data, savedAt, tabId} under
// `matrevy-draft-<name>`. clear() only removes a backup this tab wrote, so
// a clean tab never deletes another open tab's unsaved work; discard()
// removes it regardless (the user's own "Kassér"). Backups older than
// maxAgeMs are ignored and dropped.
const SITE_TAB_ID = Math.random().toString(36).slice(2);

function siteDraftBackup(name, { maxAgeMs = 14 * 24 * 60 * 60 * 1000 } = {}) {
  const key = `matrevy-draft-${name}`;
  const readRaw = () => {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || 'null');
      return parsed && typeof parsed.savedAt === 'number' ? parsed : null;
    } catch (e) {
      return null;
    }
  };
  const remove = () => { try { localStorage.removeItem(key); } catch (e) { /* unavailable */ } };
  return {
    // {data, savedAt} of a backup written by another tab/session, or null.
    read() {
      const entry = readRaw();
      if (!entry || entry.tabId === SITE_TAB_ID) return null;
      if (Date.now() - entry.savedAt > maxAgeMs) { remove(); return null; }
      return { data: entry.data, savedAt: entry.savedAt };
    },
    // false when storage is full/unavailable.
    write(data) {
      try {
        localStorage.setItem(key, JSON.stringify({ data, savedAt: Date.now(), tabId: SITE_TAB_ID }));
        return true;
      } catch (e) {
        return false;
      }
    },
    clear() {
      const entry = readRaw();
      if (entry && entry.tabId === SITE_TAB_ID) remove();
    },
    discard: remove,
  };
}

// ── Override persistence (survive a refresh during the few-second embed regen) ──
// A save sets a page's in-memory shadow (calendarOverride/
// archiveOverride) so the saving tab sees its own change immediately,
// without waiting for the server's worker to regenerate the embedded data
// file (a few seconds after the save). These two helpers back that shadow with
// localStorage so it also survives a refresh during that window — trusted
// for SITE_OVERRIDE_TTL_MS, so a tab reopened well later falls back to the
// real embedded data instead of masking someone else's concurrent edit
// behind a stale snapshot. manus-data.js's shadow deliberately stays
// in-memory-only and does not use these.
const SITE_OVERRIDE_TTL_MS = 30 * 1000;

function siteSaveOverride(resource, data) {
  const key = `matrevy-override-${resource}`;
  try {
    if (data == null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify({ data, savedAt: Date.now() }));
    }
  } catch (e) { /* storage unavailable/full — override just won't survive a refresh */ }
}

function siteLoadOverride(resource) {
  const key = `matrevy-override-${resource}`;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.savedAt !== 'number' || Date.now() - parsed.savedAt > SITE_OVERRIDE_TTL_MS) {
      localStorage.removeItem(key);
      return null;
    }
    return parsed.data;
  } catch (e) {
    return null;
  }
}

// ── Same-origin file status ──────────────────────────────────
// Whether a site file exists, and when it last changed. Replaces the old
// GitHub Contents/Commits API checks: the site's files are now served from
// the server's disk, where a file's Last-Modified only changes when that
// file is actually rewritten (unlike GitHub Pages, which stamped every file
// with the last deploy time). `path` is repo-relative, e.g.
// "archive/MatRevy_2026/manus.pdf". checkFailed covers both a failed
// request and file://, where fetch() can't reach the site at all.
async function siteFileStatus(path) {
  if (!path) return { exists: false, date: null, checkFailed: true };
  try {
    const url = '/' + path.split('/').map(encodeURIComponent).join('/');
    const res = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    if (res.status === 404) return { exists: false, date: null, checkFailed: false };
    if (!res.ok) return { exists: false, date: null, checkFailed: true };
    const lm = res.headers.get('Last-Modified');
    const date = lm ? new Date(lm) : null;
    return { exists: true, date: date && !isNaN(date.getTime()) ? date : null, checkFailed: false };
  } catch (e) {
    return { exists: false, date: null, checkFailed: true };
  }
}

// ── Opening a fetched (password-gated) file ──────────────────
// True on iPhone/iPad (iPadOS reports itself as a Mac, hence the touch
// check). Bandet's and Koordinator's files arrive as a blob, so the new tab
// has to be opened empty and pointed at it afterwards, and iOS Safari won't
// close a tab like that on Back (it does for Manus's plain PDF links). Those
// pages open the file in the same tab on iOS instead, so Back returns there.
function siteIsIos() {
  return /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

// ── Edit modal ───────────────────────────────────────────────
// Imperative overlay in the openLoginModal (site.js) style.
// Returns { overlay, modal, form, error, actions, close } — the
// caller appends its own fields to `form` and buttons to `actions`.
// Optional `opts`: `beforeClose()` runs before a user-initiated close
// (backdrop click here, plus ✕/Escape in siteOpenModalWithClose) and can
// return false to keep the modal open (e.g. to ask about unsaved changes);
// `onClose()` runs whenever the modal actually closes. The returned `close`
// always closes; `requestClose` goes through `beforeClose`.
function siteOpenEditModal(titleText, opts = {}) {
  const overlay = document.createElement('div');
  overlay.className = 'login-overlay';

  const modal = document.createElement('div');
  modal.className = 'login-modal edit-modal';

  const heading = document.createElement('h2');
  heading.textContent = titleText;
  modal.appendChild(heading);

  const form = document.createElement('div');
  modal.appendChild(form);

  const error = document.createElement('div');
  error.className = 'login-error';
  modal.appendChild(error);

  const actions = document.createElement('div');
  actions.className = 'login-actions';
  modal.appendChild(actions);

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  function close() {
    if (!overlay.isConnected) return;
    overlay.remove();
    if (opts.onClose) opts.onClose();
  }
  function requestClose() {
    if (opts.beforeClose && opts.beforeClose() === false) return;
    close();
  }
  // A click event's target can be the overlay even when the drag that
  // produced it started inside the modal — e.g. dragging a <textarea>'s
  // resize handle, or selecting text, past the modal's edge and releasing
  // over the backdrop. Checking only the click's own target closes the
  // modal on that release; requiring the *mousedown* to have also landed on
  // the overlay itself is what actually distinguishes a genuine backdrop
  // click from a drag that merely ends there.
  let backdropMousedown = false;
  overlay.addEventListener('mousedown', (e) => { backdropMousedown = e.target === overlay; });
  overlay.addEventListener('click', (e) => { if (e.target === overlay && backdropMousedown) requestClose(); });

  return { overlay, modal, form, error, actions, close, requestClose };
}

// Variant of siteOpenEditModal with an X-close button top-right instead of
// a "Luk"/"Annuller" button in the actions row, plus Escape-to-close.
// Returns the same shape (minus `overlay`, which callers don't need here).
function siteOpenModalWithClose(titleText, opts = {}) {
  const { modal, form, error, actions, close, requestClose } = siteOpenEditModal(titleText, {
    beforeClose: opts.beforeClose,
    onClose() {
      document.removeEventListener('keydown', onKeydown);
      if (opts.onClose) opts.onClose();
    },
  });
  modal.classList.add('site-modal');

  function onKeydown(e) {
    if (e.key === 'Escape') requestClose();
  }
  document.addEventListener('keydown', onKeydown);

  const closeX = document.createElement('button');
  closeX.type = 'button';
  closeX.className = 'site-modal-close';
  closeX.textContent = '✕';
  closeX.setAttribute('aria-label', 'Luk');
  closeX.addEventListener('click', requestClose);
  modal.insertBefore(closeX, modal.firstChild);

  return { modal, form, error, actions, close };
}

// Labeled field helper for the edit modal: returns the wrapper div
// with `input` attached as a property for easy value access.
function siteEditField(labelText, inputEl) {
  const wrap = document.createElement('div');
  wrap.className = 'edit-field';
  const label = document.createElement('label');
  label.textContent = labelText;
  wrap.appendChild(label);
  wrap.appendChild(inputEl);
  wrap.input = inputEl;
  return wrap;
}

// ── Custom date/time/dropdown picker fields ──────────────────
// Native <input type="date">/type="time"> and <select> hand their
// picker/dropdown UI off to the OS/browser (a closed shadow root,
// unstylable), so these factories replace them with popups built
// and styled like the rest of the site. Each factory returns a
// plain element augmented with a `.value` getter/setter (ISO date,
// 'HH:MM'/'', or the chosen option's value) and a dispatched
// 'change' event on selection, so call sites use them exactly like
// a native input/select. Originally grown for Kalender's editor;
// promoted here so every page's dropdowns/date/time fields share
// the same look (Kalender's own category picker, which needs a
// colored dot per option, stays in calendar.js but builds on the
// siteOpenFieldPopup primitive below).
let siteFieldPopupClose = null; // the one currently-open popup's close fn, if any
let siteFieldPopupAnchor = null; // the button that currently owns the open popup, if any

function siteCloseFieldPopup() {
  if (siteFieldPopupClose) { siteFieldPopupClose(); siteFieldPopupClose = null; }
  siteFieldPopupAnchor = null;
}

// Toggle helper for a field's open button: closes the popup if it's already
// open for this exact anchor (so a second click closes instead of
// re-opening an identical popup), otherwise runs `openFn` to open it fresh.
function siteToggleFieldPopup(anchor, openFn) {
  if (siteFieldPopupAnchor === anchor) { siteCloseFieldPopup(); return; }
  openFn();
}

// Positions `pop` (already appended to <body>) below its anchor button,
// flipping above and clamping horizontally so it never runs off-screen.
function sitePositionFieldPopup(pop, anchor) {
  const rect = anchor.getBoundingClientRect();
  const popRect = pop.getBoundingClientRect();
  let left = Math.min(rect.left, window.innerWidth - popRect.width - 8);
  left = Math.max(left, 8);
  let top = rect.bottom + 4;
  if (top + popRect.height > window.innerHeight - 8) top = rect.top - popRect.height - 4;
  pop.style.left = `${left}px`;
  pop.style.top = `${Math.max(top, 8)}px`;
}

// Opens `pop` anchored to `anchor` with the close-on-outside-click/Escape/
// reposition-on-scroll behaviour every field popup needs. Returns the
// close function. Escape stops propagation so it closes just the popup,
// not a surrounding edit modal too (a second Escape closes that).
function siteOpenFieldPopup(anchor, pop) {
  siteCloseFieldPopup();
  pop.style.position = 'fixed';
  document.body.appendChild(pop);
  sitePositionFieldPopup(pop, anchor);

  function onDocMousedown(e) {
    if (!pop.contains(e.target) && !anchor.contains(e.target)) close();
  }
  function onKeydown(e) {
    if (e.key === 'Escape') { e.stopPropagation(); close(); anchor.focus(); }
  }
  function onReposition() { sitePositionFieldPopup(pop, anchor); }
  document.addEventListener('mousedown', onDocMousedown, true);
  document.addEventListener('keydown', onKeydown, true);
  window.addEventListener('resize', onReposition);
  document.addEventListener('scroll', onReposition, true);

  function close() {
    document.removeEventListener('mousedown', onDocMousedown, true);
    document.removeEventListener('keydown', onKeydown, true);
    window.removeEventListener('resize', onReposition);
    document.removeEventListener('scroll', onReposition, true);
    pop.remove();
    if (siteFieldPopupClose === close) { siteFieldPopupClose = null; siteFieldPopupAnchor = null; }
  }
  siteFieldPopupClose = close;
  siteFieldPopupAnchor = anchor;
  return close;
}

// Mini month-grid popup — same day-grid math as calendar.js's month view,
// but its own compact rendering with no event chips, just pick-a-day.
function siteOpenDatePicker(anchor, currentIso, onSelect) {
  const base = currentIso ? parseIsoDate(currentIso) : new Date();
  let viewYear = base.getFullYear();
  let viewMonth = base.getMonth();

  const pop = document.createElement('div');
  pop.className = 'site-field-pop site-dp-pop';

  const header = document.createElement('div');
  header.className = 'site-dp-header';
  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'site-dp-nav';
  prevBtn.textContent = '‹';
  prevBtn.setAttribute('aria-label', 'Forrige måned');
  const label = document.createElement('span');
  label.className = 'site-dp-label';
  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'site-dp-nav';
  nextBtn.textContent = '›';
  nextBtn.setAttribute('aria-label', 'Næste måned');
  header.appendChild(prevBtn);
  header.appendChild(label);
  header.appendChild(nextBtn);
  pop.appendChild(header);

  const grid = document.createElement('div');
  grid.className = 'site-dp-grid';
  pop.appendChild(grid);

  function renderGrid() {
    label.textContent = `${DA_MONTHS[viewMonth]} ${viewYear}`;
    grid.textContent = '';
    for (const wd of DA_WEEKDAYS_SHORT) {
      const wdCell = document.createElement('span');
      wdCell.className = 'site-dp-weekday';
      wdCell.textContent = wd;
      grid.appendChild(wdCell);
    }
    const firstOffset = (new Date(viewYear, viewMonth, 1).getDay() + 6) % 7;
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const totalCells = Math.ceil((firstOffset + daysInMonth) / 7) * 7;
    const today = todayIso();
    const pad = n => String(n).padStart(2, '0');
    for (let i = 0; i < totalCells; i++) {
      const dayNum = i - firstOffset + 1;
      if (dayNum < 1 || dayNum > daysInMonth) {
        grid.appendChild(document.createElement('span'));
        continue;
      }
      const iso = `${viewYear}-${pad(viewMonth + 1)}-${pad(dayNum)}`;
      const day = document.createElement('button');
      day.type = 'button';
      day.className = 'site-dp-day';
      if (iso === today) day.classList.add('site-dp-today');
      if (iso === currentIso) day.classList.add('site-dp-selected');
      day.textContent = dayNum;
      day.addEventListener('click', () => { close(); onSelect(iso); });
      grid.appendChild(day);
    }
  }
  renderGrid();

  prevBtn.addEventListener('click', () => {
    viewMonth--; if (viewMonth < 0) { viewMonth = 11; viewYear--; }
    renderGrid();
  });
  nextBtn.addEventListener('click', () => {
    viewMonth++; if (viewMonth > 11) { viewMonth = 0; viewYear++; }
    renderGrid();
  });

  const close = siteOpenFieldPopup(anchor, pop);
}

// `format` writes the chosen date on the button (e.g.
// formatDaDateShortCompact where two fields share a line).
function siteCreateDateField(initialIso, format = formatDaDateShort) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'site-field-btn';
  const text = document.createElement('span');
  text.className = 'site-field-text';
  const chevron = document.createElement('span');
  chevron.className = 'site-field-chevron';
  chevron.textContent = '▾';
  btn.appendChild(text);
  btn.appendChild(chevron);

  let _value = initialIso || '';
  function render() {
    text.textContent = _value ? format(_value) : 'Vælg dato';
    text.classList.toggle('site-field-placeholder', !_value);
  }
  Object.defineProperty(btn, 'value', {
    get() { return _value; },
    set(v) { _value = v; render(); },
  });
  render();

  btn.addEventListener('click', () => {
    siteToggleFieldPopup(btn, () => {
      siteOpenDatePicker(btn, _value, (iso) => {
        _value = iso;
        render();
        btn.dispatchEvent(new Event('change'));
      });
    });
  });
  return btn;
}

// Flat, scrollable list of quarter-hour times (matching Øveplan's own
// 15-min step convention) plus a clear row, since start/end are optional.
function siteTimeOptions() {
  const opts = [];
  for (let h = 0; h < 24; h++) {
    for (let m = 0; m < 60; m += 15) opts.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
  }
  return opts;
}

// `opts.endOfDayOption` pins an always-visible "23:59" row below the
// scrollable 15-min list (mirrors "Ingen tid" pinned above it) — used by
// Formularer's deadline field, where a deadline genuinely open "through the
// end of the day" needs an exact time the 15-min grid can't express.
function siteOpenTimePicker(anchor, currentValue, onSelect, opts) {
  const pop = document.createElement('div');
  pop.className = 'site-field-pop site-tp-pop';

  const clearRow = document.createElement('button');
  clearRow.type = 'button';
  clearRow.className = 'site-list-row site-tp-clear';
  clearRow.textContent = 'Ingen tid';
  clearRow.addEventListener('click', () => { close(); onSelect(''); });
  pop.appendChild(clearRow);

  const list = document.createElement('div');
  list.className = 'site-tp-list';
  pop.appendChild(list);

  let selectedRow = null;
  for (const t of siteTimeOptions()) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'site-list-row';
    row.textContent = t;
    if (t === currentValue) { row.classList.add('site-list-selected'); selectedRow = row; }
    row.addEventListener('click', () => { close(); onSelect(t); });
    list.appendChild(row);
  }

  if (opts && opts.endOfDayOption) {
    const endRow = document.createElement('button');
    endRow.type = 'button';
    endRow.className = 'site-list-row site-tp-end';
    endRow.textContent = '23:59';
    if (currentValue === '23:59') { endRow.classList.add('site-list-selected'); selectedRow = endRow; }
    endRow.addEventListener('click', () => { close(); onSelect('23:59'); });
    pop.appendChild(endRow);
  }

  const close = siteOpenFieldPopup(anchor, pop);
  if (selectedRow) selectedRow.scrollIntoView({ block: 'center' });
}

// Accepts what a user is likely to type — "14:30", "14.30", "930", "0930" —
// and normalizes to strict "HH:MM", or null if unparseable. Kept forgiving
// but not lenient enough to accept outright garbage (hour/minute bounds).
function siteParseTimeInput(raw) {
  const s = raw.trim();
  if (!s) return '';
  let m = s.match(/^([0-2]?\d)[:.]([0-5]\d)$/);
  if (!m) m = s.match(/^(\d{1,2})(\d{2})$/);
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

// Built via createElementNS (not innerHTML — the page's DOM-building rule
// applies to markup fragments same as to data) so the toggle reads as a
// clock, echoing the native time input's old picker icon.
function siteClockIcon() {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.3');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const circle = document.createElementNS(svgNS, 'circle');
  circle.setAttribute('cx', '8');
  circle.setAttribute('cy', '8');
  circle.setAttribute('r', '6.5');
  svg.appendChild(circle);
  const hands = document.createElementNS(svgNS, 'path');
  hands.setAttribute('d', 'M8 4.5V8l2.8 1.6');
  svg.appendChild(hands);
  return svg;
}

// A typeable text field (unlike the date field — free typing plus a picker
// toggle) since a start/end time is easier to type ("14:30") than to click
// through a list, and this restores the native input's old typing behaviour.
function siteCreateTimeField(initialValue) {
  const wrap = document.createElement('div');
  wrap.className = 'site-field-combo';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'site-field-input';
  input.placeholder = 'tt:mm';
  input.autocomplete = 'off';
  input.inputMode = 'numeric';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'site-field-toggle';
  toggle.appendChild(siteClockIcon());
  toggle.setAttribute('aria-label', 'Vælg tidspunkt');

  wrap.appendChild(input);
  wrap.appendChild(toggle);

  let _value = initialValue || '';
  input.value = _value;

  Object.defineProperty(wrap, 'value', {
    get() { return _value; },
    set(v) { _value = v || ''; input.value = _value; },
  });

  function commit(newValue, dispatch) {
    const changed = newValue !== _value;
    _value = newValue;
    input.value = _value;
    if (dispatch && changed) wrap.dispatchEvent(new Event('change'));
  }

  input.addEventListener('blur', () => {
    const parsed = siteParseTimeInput(input.value);
    if (parsed === null) { input.value = _value; return; } // revert, keep last valid value
    commit(parsed, true);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
  });

  toggle.addEventListener('click', () => {
    siteToggleFieldPopup(toggle, () => {
      siteOpenTimePicker(toggle, _value, (t) => commit(t, true));
    });
  });

  return wrap;
}

// A date field that folds a deadline's optional time into the same button
// (Formularer's "Frist") rather than a separate field: picking a day
// re-opens the SAME popup one step further, as a time list — "Ingen tid"
// there keeps it a date-only deadline, any other row appends a time.
// Value is a bare 'YYYY-MM-DD' or a 'YYYY-MM-DDTHH:MM' pair, matching
// parseIsoDateTime's own format. The date is applied (and 'change' fires)
// as soon as a day is picked, before the time step even opens, so
// dismissing the time step (Escape/outside click) still keeps that date —
// it only refines an already-committed pick, never gates it.
function siteCreateDateTimeField(initialValue) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'site-field-btn';
  const text = document.createElement('span');
  text.className = 'site-field-text';
  const chevron = document.createElement('span');
  chevron.className = 'site-field-chevron';
  chevron.textContent = '▾';
  btn.appendChild(text);
  btn.appendChild(chevron);

  let _value = initialValue || '';
  function render() {
    if (!_value) {
      text.textContent = 'Vælg dato';
      text.classList.add('site-field-placeholder');
      return;
    }
    text.classList.remove('site-field-placeholder');
    text.textContent = formatDaDateMaybeTime(_value);
  }
  Object.defineProperty(btn, 'value', {
    get() { return _value; },
    set(v) { _value = v || ''; render(); },
  });
  render();

  btn.addEventListener('click', () => {
    siteToggleFieldPopup(btn, () => {
      const [currentDate, currentTime] = _value.split('T');
      siteOpenDatePicker(btn, currentDate || '', (iso) => {
        _value = currentTime ? `${iso}T${currentTime}` : iso;
        render();
        btn.dispatchEvent(new Event('change'));
        siteOpenTimePicker(btn, currentTime || '', (t) => {
          _value = t ? `${iso}T${t}` : iso;
          render();
          btn.dispatchEvent(new Event('change'));
        }, { endOfDayOption: true });
      });
    });
  });
  return btn;
}

// Generic dropdown popup: `options` is [{value, label}]. For a plain
// <select> replacement with no per-option colour (Forside's Synlighed
// field, Budget's category fields) — see calendar.js's
// openCalCategoryPicker/calCreateCategoryField for the coloured-dot
// variant, built on the siteOpenFieldPopup primitive above.
function siteOpenDropdownPicker(anchor, options, currentValue, onSelect) {
  const pop = document.createElement('div');
  pop.className = 'site-field-pop site-dd-pop';

  for (const opt of options) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'site-list-row';
    if (opt.value === currentValue) row.classList.add('site-list-selected');
    row.textContent = opt.label;
    row.addEventListener('click', () => { close(); onSelect(opt.value); });
    pop.appendChild(row);
  }

  const close = siteOpenFieldPopup(anchor, pop);
}

function siteCreateDropdownField(options, initialValue, placeholder) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'site-field-btn';
  const text = document.createElement('span');
  text.className = 'site-field-text';
  const chevron = document.createElement('span');
  chevron.className = 'site-field-chevron';
  chevron.textContent = '▾';
  btn.appendChild(text);
  btn.appendChild(chevron);

  let _value = initialValue != null ? initialValue : '';
  function render() {
    const opt = options.find((o) => o.value === _value);
    text.textContent = opt ? opt.label : (placeholder || 'Vælg');
    text.classList.toggle('site-field-placeholder', !opt);
  }
  Object.defineProperty(btn, 'value', {
    get() { return _value; },
    set(v) { _value = v; render(); },
  });
  render();

  btn.addEventListener('click', () => {
    siteToggleFieldPopup(btn, () => {
      siteOpenDropdownPicker(btn, options, _value, (v) => {
        _value = v;
        render();
        btn.dispatchEvent(new Event('change'));
      });
    });
  });
  return btn;
}

// ── Small phone screens ──────────────────────────────────────
// A phone held upright (at most ~440px wide), but not one turned on its
// side (from 568px), which has room for a sheet's fixed columns. Used where
// the site-wide 719px breakpoint would hit both; style.css and
// stjerneark.css repeat the number.
const siteSmallScreen = window.matchMedia('(max-width: 540px)');

// ── Sticky sheet header ──────────────────────────────────────
// A long sheet scrolls with the page, and its header row follows it down
// so the column titles stay under the site header. The sheet's wrapper
// scrolls sideways (overflow-x), which rules out CSS `position: sticky;
// top`, so each header cell is shifted with a transform instead (once per
// animation frame on scroll/resize), clamped to the sheet's own height.
// `head` is a <thead> (its <th> cells move) or any other element, e.g. a
// div grid's header row (moves as a whole); `container` is what it may not
// leave (default: its table, else its parent). Call it after every render;
// heads that left the page are dropped on the next sync. A table with
// .site-sheet-unpin (style.css) keeps its header in place on a small phone
// screen, where fixed rows and columns leave too little room for the rest.
const siteStickyHeads = new Map();
let siteStickyFrame = 0;
let siteStickyWired = false;

function siteStickyHead(head, container) {
  if (!head) return;
  head.classList.add('site-sticky-head');
  siteStickyHeads.set(head, container || head.closest('table') || head.parentElement);
  if (!siteStickyWired) {
    siteStickyWired = true;
    window.addEventListener('scroll', siteScheduleStickyHeads, { passive: true });
    window.addEventListener('resize', siteScheduleStickyHeads);
  }
  siteScheduleStickyHeads();
}

function siteScheduleStickyHeads() {
  if (!siteStickyFrame) siteStickyFrame = requestAnimationFrame(siteSyncStickyHeads);
}

function siteSyncStickyHeads() {
  siteStickyFrame = 0;
  const header = document.querySelector('.site-header');
  const top = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
  for (const [head, container] of siteStickyHeads) {
    if (!head.isConnected) { siteStickyHeads.delete(head); continue; }
    const cells = head.tagName === 'THEAD' ? head.querySelectorAll('th') : [head];
    // Measured without the current shift.
    const box = container.getBoundingClientRect();
    const headHeight = head.getBoundingClientRect().height;
    const foot = container.tFoot ? container.tFoot.getBoundingClientRect().height : 0;
    const max = Math.max(0, box.height - headHeight - foot);
    const unpinned = siteSmallScreen.matches && container.classList.contains('site-sheet-unpin');
    const offset = unpinned ? 0 : Math.round(Math.min(max, Math.max(0, top - box.top)));
    const transform = offset ? `translateY(${offset}px)` : '';
    for (const cell of cells) cell.style.transform = transform;
    head.classList.toggle('site-sticky-floating', offset > 0);
  }
}

// ── Tab bars that scroll sideways ────────────────────────────
// Pages rebuild their .site-tabs on every render, and a new bar starts
// scrolled to the first tab. On a phone that can leave the chosen tab out
// of view, so each page calls this with the bar it just built. Waits a
// frame: the bar may not be in the page yet, and it runs before the paint.
function siteShowActiveTab(bar) {
  requestAnimationFrame(() => {
    const tab = bar.querySelector('.site-tab.active');
    if (!tab || bar.scrollWidth <= bar.clientWidth) return;
    const barBox = bar.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    bar.scrollLeft += (tabBox.left + tabBox.width / 2) - (barBox.left + barBox.width / 2);
  });
}

// ── Collapsible header row ───────────────────────────────────
// The shared .site-collapse toggle (style.css): <tag class=
// "site-collapse-heading"><button class="site-collapse" aria-expanded>
// <span class="site-chevron">▾</span><span>title</span></button></tag>.
// The whole row is the click target; the chevron rotates via
// aria-expanded. `body` (optional) is hidden while collapsed;
// onToggle(open) runs after each click (e.g. to remember the state).
// `title` may be a string or a node (e.g. a title with a count beside it).
function siteCollapseHeading(tag, title, { open = true, body = null, onToggle = null, className = '' } = {}) {
  const heading = document.createElement(tag);
  heading.className = 'site-collapse-heading' + (className ? ` ${className}` : '');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'site-collapse';
  const chevron = document.createElement('span');
  chevron.className = 'site-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.textContent = '▾';
  const label = document.createElement('span');
  label.className = 'site-collapse-title';
  if (typeof title === 'string') label.textContent = title;
  else if (title) label.appendChild(title);
  button.append(chevron, label);
  heading.appendChild(button);
  let isOpen = open;
  const apply = () => {
    button.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    if (body) body.hidden = !isOpen;
  };
  button.addEventListener('click', () => {
    isOpen = !isOpen;
    apply();
    if (onToggle) onToggle(isOpen);
  });
  apply();
  return { heading, button };
}

// ── Edit-mode toggle (pencil → check) ────────────────────────
// The card-head button that turns a card's in-place editing on and off
// (CLAUDE.md "Site-wide components"): a pencil while reading, an amber
// check mark while editing. `editing` picks the icon; onClick decides
// what a click does (enter edit mode, or save and leave it). Labels are
// the tooltip/aria-label.
function siteIcon(size, strokeWidth, paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', strokeWidth);
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

function siteEditToggle(editing, onClick, { editLabel = 'Rediger', doneLabel = 'Færdig' } = {}) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'site-icon-btn site-edit-toggle' + (editing ? ' site-icon-on' : '');
  const label = editing ? doneLabel : editLabel;
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.setAttribute('aria-pressed', editing ? 'true' : 'false');
  btn.appendChild(editing
    ? siteIcon('16', '1.6', ['M3 8.5l3.2 3.2L13 5'])
    : siteIcon('15', '1.3', ['M10.5 2.5l3 3-8 8-3.4 0.9 0.9-3.4z', 'M9 4l3 3']));
  btn.addEventListener('click', onClick);
  return btn;
}
