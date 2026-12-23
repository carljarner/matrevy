/* =========================================================
   Matematikrevyen – Budget page (budget.html)

   Two audiences, one page:
   - Revyster get a submit form to request reimbursement for an
     expense they paid (category, amount, name, phone, receipt
     photo, comment).
   - Admins (kasserer) review pending requests and approve them
     (paid) — which assigns the next bilagsnummer, renames the
     receipt to "<kategori>_<n>.<ext>" and moves it into the ledger —
     plus a read-only browser of paid expenses by category.
   - Bosses get the same management view, read-only (budgetReadOnly).

   Unlike the other data-driven pages, the budget data is PRIVATE:
   it never touches the public repo / embed pipeline. Everything
   is read/written through authenticated actions on the same PHP
   endpoint (site.js's SITE_API_ENDPOINT), backed by files in a
   private folder on web-1 — names, phone numbers and receipts stay off
   GitHub.

   Rendering rule (as elsewhere): createElement/textContent only,
   never innerHTML.
   ========================================================= */

'use strict';

// ── Categories (per-year data, loaded from the server — see budgetState.categories
// below; no longer a fixed client-side list. update-data.php's
// budget_default_categories()/budget_load_categories() are the server-side
// counterpart, one categories.json per budget year.) ─

function budgetCategoryLabel(key, categories) {
  const c = (categories || []).find((x) => x.key === key);
  return c ? c.label : key;
}

// Option list for siteCreateDropdownField (site-utils.js), optionally
// prefixed with an empty "not yet chosen" placeholder row.
function budgetCategoryOptions(categories, placeholder) {
  const opts = (categories || []).map((c) => ({ value: c.key, label: c.label }));
  return placeholder ? [{ value: '', label: 'Vælg kategori …' }, ...opts] : opts;
}

// True if `key` matches a category currently in `categories` — used to gate
// approval and flag "orphaned" pending requests whose category was deleted
// after submission (see budget_submit's server-side comment for why that's
// accepted rather than rejected).
function budgetCategoryIsValid(key, categories) {
  return (categories || []).some((c) => c.key === key);
}

// The one budget expense category key that gates the stregregnskab
// breakdown requirement — see server/update-data.php's
// budget_streg_category_key() (must match exactly).
function budgetStregCategoryKey() {
  return 'stregnskab';
}

// Expense categories shown in the main Budget sheet (planned/brugt/rest
// table + its totals) — excludes Stregnskab, which is tracked entirely
// through stregregnskab's own accounting (see stregComputeIndkobByKey) and
// isn't meant to be planned/budgeted for like an ordinary category, even
// though it stays selectable (and non-deletable) everywhere else, e.g. the
// revyst submit form and "Rediger kategorier".
function budgetSheetExpenseCategories() {
  return budgetState.categories.expense.filter((c) => c.key !== budgetStregCategoryKey());
}

// ── Small DOM helper ─────────────────────────────────────────
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// The page's shared <h1> (budget.html) is static markup used by both the
// admin view and the revyst/boss submit form — this is the one place either
// updates it to track whichever year is actually relevant.
function budgetSetPageTitle(year) {
  const h1 = document.getElementById('budget-page-title');
  if (h1) h1.textContent = 'Budget for MatRevy' + (year != null ? ' ' + year : '');
}

function formatKr(amount) {
  const n = Number(amount) || 0;
  return n.toLocaleString('da-DK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' kr';
}

// ISO date (YYYY-MM-DD) → dd/mm/yyyy; '-' when missing/invalid.
function formatDaNumeric(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '-';
}

// Accepts Danish comma decimals too.
function parseAmount(str) {
  const n = parseFloat(String(str).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
}

// ── Receipt image → JPEG base64 ──────────────────────────────
// Self-contained (archive.js's helpers are NOT loaded on this page).
// Re-encodes to JPEG via <canvas> so the stored file is always a .jpg,
// regardless of what the phone hands us (HEIC/PNG/JPEG). Two decode
// paths for cross-browser robustness — createImageBitmap where it
// works, an <img> element (which iOS Safari can decode HEIC through)
// as fallback — then a last-resort fallback to the original bytes so
// a submit never hard-fails on an odd image.
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result);
      const i = s.indexOf(',');
      resolve(i === -1 ? s : s.slice(i + 1));
    };
    reader.onerror = () => reject(new Error('read_failed'));
    reader.readAsDataURL(blob);
  });
}

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode_failed')); };
    img.src = url;
  });
}

async function compressReceiptImage(file, { maxWidth = 1600, quality = 0.8 } = {}) {
  let source, width, height;
  try {
    const bitmap = await createImageBitmap(file);
    source = bitmap; width = bitmap.width; height = bitmap.height;
  } catch (e) {
    const img = await loadImageElement(file); // e.g. iOS Safari / HEIC
    source = img; width = img.naturalWidth || img.width; height = img.naturalHeight || img.height;
  }
  if (!width || !height) throw new Error('empty_image');
  const scale = Math.min(1, maxWidth / width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (!blob) throw new Error('encode_failed');
  return blob;
}

function isPdfFile(file) {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
}

// Returns { base64, size, ext } for upload. A PDF is sent through
// unchanged (there's nothing to re-encode/downscale) with ext:'pdf';
// an image prefers a re-encoded/downscaled JPEG, falling back to the
// original file bytes if the browser can't process it at all (better
// a big-but-working receipt than a blocked submit) — always ext:'jpg'.
async function receiptToBase64(file) {
  if (isPdfFile(file)) {
    return { base64: await blobToBase64(file), size: file.size, ext: 'pdf' };
  }
  let blob;
  try {
    blob = await compressReceiptImage(file);
  } catch (e) {
    blob = file;
  }
  return { base64: await blobToBase64(blob), size: blob.size, ext: 'jpg' };
}

// ── Authenticated API ────────────────────────────────────────
// Works for revyst AND admin: the password is whichever level the
// visitor logged in with (getSiteAuth().password), unlike
// site-utils' siteResolvePassword which only returns the admin
// login password. Falls back to the shared sessionStorage pin /
// prompt (same key as the manus tool) for parity.
function budgetResolvePassword() {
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

function budgetMapError(status) {
  if (status === 401 || status === 403) return 'Forkert eller utilstrækkelig adgangskode. Log ind igen.';
  if (status === 413) return 'Filen er for stor. Maks. 5 MB.';
  if (status === 404) return 'Ikke fundet. Genindlæs siden og prøv igen.';
  return 'Der opstod en serverfejl. Prøv igen senere.';
}

// Returns { ok: true, data } or { ok: false, message }.
async function budgetApi(action, body) {
  const password = budgetResolvePassword();
  if (!password) return { ok: false, message: '' };
  let res;
  try {
    res = await fetch(SITE_API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, password, ...body }),
    });
  } catch (e) {
    return { ok: false, message: 'Kunne ikke oprette forbindelse til serveren. Tjek din internetforbindelse.' };
  }
  // Require a real {ok:true} JSON body — a PHP fatal error (or a WAF
  // challenge) can come back as HTTP 200 with an HTML body, and must
  // NOT be mistaken for success.
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) {
    // Surface the server's own error code (e.g. "unknown_action" when the
    // deployed PHP predates a handler) instead of a generic message, so a
    // deploy gap is diagnosable rather than silent.
    const detail = data && typeof data.error === 'string' ? data.error : '';
    const base = budgetMapError(res.status);
    return { ok: false, message: detail ? `${base} (${detail})` : base };
  }
  if (!data || data.ok !== true) {
    const detail = data && typeof data.error === 'string' ? data.error : '';
    return { ok: false, message: detail
      ? `Serverfejl: ${detail}`
      : 'Uventet svar fra serveren. Prøv igen senere.' };
  }
  return { ok: true, data };
}

// Fetches a receipt image (private, password-gated) as an object URL. Reads
// the module-level budgetViewId directly (rather than taking an id
// parameter) since every call site is already inside the admin view, where
// that's always the right budget to target.
async function budgetFetchReceipt(file) {
  const password = budgetResolvePassword();
  if (!password) return null;
  try {
    const res = await fetch(SITE_API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'budget_receipt', password, file, budgetId: budgetViewId }),
    });
    if (!res.ok) return null;
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } catch (e) {
    return null;
  }
}

// ── Revyst: reimbursement submit form ────────────────────────
function renderRevystForm(root) {
  // Non-blocking: a revyst/boss login already resolved to render this form
  // at all, so this never prompts — it just fills in the year once known.
  budgetApi('budget_active_year_info', {}).then((result) => {
    if (result.ok && result.data) budgetSetPageTitle(result.data.year);
  });

  const card = el('section', 'card budget-form');
  card.appendChild(el('h2', null, 'Indsend et udlæg'));

  const intro = el('p', 'budget-intro',
    'Har du lagt penge ud for revyen? Udfyld formularen, så sender vi pengene retur. '
    + 'Oplysningerne gemmes privat og kan kun ses af koordinatorerne.');
  card.appendChild(intro);

  // Category — loaded async from the server (categories are per-year data
  // now, not a fixed client-side list), same non-blocking pattern as the
  // budget_active_year_info call above. The options array is mutated in
  // place and the dropdown's own value re-set to force a re-render against
  // it, rather than rebuilding the field once the real list arrives.
  const categoryOptions = [{ value: '', label: 'Henter kategorier …' }];
  const categorySelect = siteCreateDropdownField(categoryOptions, '');
  categorySelect.disabled = true;
  card.appendChild(siteEditField('Kategori', categorySelect));
  budgetApi('budget_active_categories', {}).then((result) => {
    categoryOptions.length = 0;
    if (result.ok && result.data && result.data.year == null) {
      // A real, expected state (see budget_set_active_year's "Intet valgt"
      // option) — not a fetch failure, so it gets its own honest message
      // instead of "kunne ikke hente kategorier".
      categoryOptions.push({ value: '', label: 'Intet aktivt budgetår' });
      setMsg('Der er i øjeblikket intet aktivt budgetår. Der kan ikke indsendes udlæg lige nu.', 'error');
      submitBtn.disabled = true;
    } else if (result.ok && result.data && Array.isArray(result.data.expense)) {
      categoryOptions.push(
        { value: '', label: 'Vælg kategori …' },
        ...result.data.expense.map((c) => ({ value: c.key, label: c.label }))
      );
      categorySelect.disabled = false;
    } else {
      categoryOptions.push({ value: '', label: 'Kunne ikke hente kategorier' });
      setMsg('Kunne ikke hente kategorier. Genindlæs siden.', 'error');
    }
    categorySelect.value = categorySelect.value; // re-render against the now-real list
  });

  // Amount + date row-ish (amount only for now)
  const amountInput = el('input');
  amountInput.type = 'text';
  amountInput.inputMode = 'decimal';
  amountInput.placeholder = 'fx 249,50';
  card.appendChild(siteEditField('Beløb (kr)', amountInput));

  const nameInput = el('input');
  nameInput.type = 'text';
  nameInput.autocomplete = 'name';
  card.appendChild(siteEditField('Dit navn', nameInput));

  const phoneInput = el('input');
  phoneInput.type = 'tel';
  phoneInput.autocomplete = 'tel';
  phoneInput.placeholder = 'til MobilePay';
  card.appendChild(siteEditField('Telefonnummer', phoneInput));

  const receiptInput = el('input', 'site-file-input');
  receiptInput.type = 'file';
  receiptInput.accept = 'image/*,application/pdf';
  card.appendChild(siteEditField('Kvittering (billede eller PDF)', receiptInput));

  const commentInput = el('textarea');
  commentInput.placeholder = 'valgfrit';
  card.appendChild(siteEditField('Kommentar', commentInput));

  const msg = el('div', 'budget-msg');
  card.appendChild(msg);

  const submitBtn = el('button', 'site-btn-success', 'Send udlæg');
  submitBtn.type = 'button';
  card.appendChild(submitBtn);

  function setMsg(text, kind) {
    msg.textContent = text;
    msg.className = 'budget-msg' + (kind ? ' ' + kind : '');
  }

  submitBtn.addEventListener('click', async () => {
    const category = categorySelect.value;
    const amount = parseAmount(amountInput.value);
    const name = nameInput.value.trim();
    const phone = phoneInput.value.trim();
    const comment = commentInput.value.trim();
    const file = receiptInput.files && receiptInput.files[0];

    if (!category) return setMsg('Vælg en kategori.', 'error');
    if (!(amount > 0)) return setMsg('Angiv et gyldigt beløb.', 'error');
    if (!name) return setMsg('Skriv dit navn.', 'error');
    if (!phone) return setMsg('Skriv dit telefonnummer.', 'error');
    if (!file) return setMsg('Vedhæft en kvittering (billede eller PDF).', 'error');

    submitBtn.disabled = true;
    setMsg('Sender …', null);
    try {
      const { base64: receiptBase64, size, ext: receiptExt } = await receiptToBase64(file);
      if (size > 5 * 1024 * 1024) {
        submitBtn.disabled = false;
        return setMsg('Filen er for stor (maks. 5 MB). Prøv en mindre fil.', 'error');
      }
      const result = await budgetApi('budget_submit', {
        category, amount, name, phone, comment, receiptBase64, receiptExt,
      });
      if (result.ok) {
        categorySelect.value = '';
        amountInput.value = '';
        commentInput.value = '';
        receiptInput.value = '';
        setMsg('Tak! Dit udlæg er sendt til kassereren.', 'ok');
      } else if (result.message) {
        setMsg(result.message, 'error');
      } else {
        setMsg('', null); // cancelled password prompt
      }
    } catch (e) {
      setMsg('Kunne ikke behandle filen. Prøv en anden fil.', 'error');
    }
    submitBtn.disabled = false;
  });

  root.appendChild(card);
}

// Small icon button that fetches a receipt (private, password-gated) lazily
// on click and opens it in a new tab — the same convention as the paid
// ledger's own "Se kvittering" button (.budget-icon-btn/budgetPictureIcon),
// reused here for pending requests too. Works identically for an image or a
// PDF receipt (window.open just displays whatever the browser gets), so
// there's no image-vs-PDF branching needed here unlike the old inline
// thumbnail this replaces.
function budgetReceiptIconBtn(file) {
  const btn = el('button', 'site-icon-btn budget-icon-btn');
  btn.type = 'button';
  btn.setAttribute('aria-label', 'Se kvittering');
  btn.appendChild(budgetPictureIcon());
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const url = await budgetFetchReceipt(file);
    btn.disabled = false;
    if (url) window.open(url, '_blank');
  });
  return btn;
}

// ── Admin: management view ───────────────────────────────────
let budgetState = { requests: [], expenses: [], lastN: {}, budget: { planned: {}, income: [] }, categories: { expense: [], income: [] } };
let budgetPaidFilter = 'alle';
let budgetPaidExpanded = false;
const BUDGET_PAID_PAGE_SIZE = 10;

// Boss sees the whole management view, but only admin can change anything
// (every write action stays admin-level server-side). Follows the header's
// level switch, so an admin viewing as Boss gets this view too.
function budgetReadOnly() {
  return !siteHasLevel('admin');
}

// Locks one of the admin view's always-editable inputs in the read-only view.
function budgetMarkReadOnly(input) {
  if (!budgetReadOnly()) return;
  input.readOnly = true;
  input.tabIndex = -1;
  input.classList.add('budget-input-readonly');
}

// The Budget sheet's planned/income amounts as plain formatted text instead.
// Keeps the input's raw `value`, which updateSheetTotals() reads.
function budgetReadOnlyAmount(input) {
  const span = el('span', 'budget-amount-readonly', formatKr(parseAmount(input.value) || 0));
  span.value = input.value;
  return span;
}

// Which budget the admin view is currently displaying/editing — decoupled
// from which budget is "active" (where new revyst submissions/receipts
// land, see budgetActiveId below): viewing a past budget for corrections
// (e.g. via "Tilføj udgift") must never change where new uploads go. Keyed
// by budgetId (a stable string, e.g. "2026" for a legacy budget or
// "2026_jubilaeum" for one created after multiple budgets per year became
// possible — see server/update-data.php's budget_slugify_budget_id), NOT
// by the plain year number, which is no longer unique. Persisted in
// localStorage so a page refresh keeps showing whatever budget the admin
// last picked in the "Viser budget for" toggle, instead of always
// resetting to the active one — budgetSetViewId() is the only thing that
// should ever assign budgetViewId, so every change stays persisted. Both
// start from whatever's persisted (null if nothing/invalid — the server
// resolves budgetViewId=null to "the active budget", see
// budget_resolve_budget_id in update-data.php — so a first-ever visit
// still shows the active budget without this client needing to already
// know it).
const BUDGET_VIEW_ID_KEY = 'matrevy-budget-view-id';

function budgetLoadPersistedViewId() {
  try {
    const raw = localStorage.getItem(BUDGET_VIEW_ID_KEY);
    return raw ? raw : null;
  } catch (e) {
    return null;
  }
}

function budgetSetViewId(id) {
  budgetViewId = id;
  try {
    if (id == null) localStorage.removeItem(BUDGET_VIEW_ID_KEY);
    else localStorage.setItem(BUDGET_VIEW_ID_KEY, id);
  } catch (e) { /* ignore (private browsing, storage disabled, ...) */ }
}

let budgetViewId = budgetLoadPersistedViewId();
let budgetActiveId = null;
let budgetYearsList = []; // [{budgetId, year, label, createdAt}], from years.json

// ── Stregregnskab (bar tally accounting) — view-mode state ──
// A persisted view-mode flag (mirrors Kalender's own view-toggle
// persistence via localStorage) so a refresh mid-bar-shift doesn't
// silently drop back to the ordinary budget sheet. stregState/
// stregLoadedForBudgetId are the module-level cache for whichever
// budget's tally sheet was last fetched — lazy, only loaded once streg
// mode is actually entered (see loadAndRenderAdmin below), and re-fetched
// whenever budgetViewId has moved on since the last fetch.
const BUDGET_STREG_MODE_KEY = 'matrevy-budget-streg-mode';

function budgetLoadStregMode() {
  try { return localStorage.getItem(BUDGET_STREG_MODE_KEY) === '1'; } catch (e) { return false; }
}

function budgetSetStregMode(on) {
  budgetStregMode = on;
  try {
    if (on) localStorage.setItem(BUDGET_STREG_MODE_KEY, '1');
    else localStorage.removeItem(BUDGET_STREG_MODE_KEY);
  } catch (e) { /* ignore (private browsing, storage disabled, ...) */ }
}

let budgetStregMode = budgetLoadStregMode();
let stregState = null; // {categories, rows, connection, mad, updatedAt, error?}
let stregLoadedForBudgetId; // budgetId stregState was last fetched for

// Always loaded (not just in Streg mode, see loadAndRenderAdmin) — the
// Budget-mode pending-request flow needs stregState.categories to render
// the drink-type breakdown table and to check whether a Stregnskab request
// is ready to approve (stregBreakdownIsComplete).
async function stregEnsureLoaded() {
  if (stregLoadedForBudgetId === budgetViewId && stregState) return;
  const result = await budgetApi('streg_read', { budgetId: budgetViewId });
  if (!result.ok) {
    stregState = { categories: [], rows: [], connection: null, error: result.message || 'Kunne ikke hente stregregnskabet.' };
  } else {
    stregState = {
      categories: result.data.categories || [],
      rows: result.data.rows || [],
      connection: result.data.connection || null,
      mad: result.data.mad || null,
      updatedAt: result.data.updatedAt || null,
    };
  }
  stregLoadedForBudgetId = budgetViewId;
}

async function loadAndRenderAdmin(root, { showLoading = true } = {}) {
  // A full reload (year switch, post-save refresh, ...) always lands back
  // in the normal sheet view, never mid-category-edit.
  budgetCategoriesEditMode = false;
  // Same for the stregregnskab grid's own draft — a fresh load always
  // starts from a clean draft matching whatever was actually saved.
  stregSheetDraft = null;
  if (showLoading) {
    root.replaceChildren();
    const loading = el('p', 'budget-intro', 'Henter budgetdata …');
    root.appendChild(loading);
  }

  let result = await budgetApi('budget_read', { budgetId: budgetViewId });
  root.replaceChildren();
  if (!result.ok) {
    if (result.message) root.appendChild(el('p', 'budget-msg error', result.message));
    return;
  }
  let data = result.data || {};

  // budget_read's own bootstrap branch (update-data.php) returns
  // budgetId:null whenever there's no active budget and no explicit one
  // was requested — that's ambiguous client-side: it's either a genuinely
  // brand-new deploy (data.years is empty) or the previously-active budget
  // was just deleted while other budgets still exist. In the latter case,
  // re-resolve explicitly against the most recent remaining budget so the
  // admin still lands on real data instead of the empty bootstrap screen.
  if (data.budgetId == null && Array.isArray(data.years) && data.years.length > 0) {
    const fallback = data.years.slice()
      .sort((a, b) => b.year - a.year || String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    result = await budgetApi('budget_read', { budgetId: fallback.budgetId });
    if (!result.ok) {
      if (result.message) root.appendChild(el('p', 'budget-msg error', result.message));
      return;
    }
    data = result.data || {};
  }

  budgetSetViewId(data.budgetId != null ? data.budgetId : budgetViewId);
  // Always trust the server's activeBudgetId, including null — the old
  // "keep the previous value" fallback meant a just-deleted active budget
  // stayed shown as active until the next unrelated reload.
  budgetActiveId = data.activeBudgetId;
  budgetYearsList = Array.isArray(data.years) ? data.years : budgetYearsList;
  budgetSetPageTitle(data.year);

  // True bootstrap: no budget could be resolved at all (data.years empty
  // too — a brand-new deploy). The year toolbar renders full-width,
  // standing in for the whole page, until the admin creates + activates
  // the first budget via it.
  if (data.budgetId == null) {
    renderYearToolbar(root);
    root.appendChild(el('p', 'budget-intro', 'Der er endnu ikke oprettet et budget. Opret det første ovenfor.'));
    return;
  }

  budgetState.requests = (data.requests && data.requests.requests) || [];
  budgetState.expenses = (data.expenses && data.expenses.expenses) || [];
  budgetState.lastN = (data.expenses && data.expenses.lastN) || {};
  const b = data.budget || {};
  budgetState.budget = {
    planned: (b.planned && typeof b.planned === 'object') ? b.planned : {},
    income: Array.isArray(b.income) ? b.income : [],
  };
  const cats = data.categories || {};
  budgetState.categories = {
    expense: Array.isArray(cats.expense) ? cats.expense : [],
    income: Array.isArray(cats.income) ? cats.income : [],
  };

  // Always loaded, not just in Streg mode: Afventende udlæg (Budget mode)
  // needs stregState.categories to render/validate a Stregnskab request's
  // drink-type breakdown (see stregBreakdownIsComplete, openRequestEditModal).
  await stregEnsureLoaded();

  renderBudgetModeTabs(root);

  // Streg mode: the collapsible Priser card, the Formularer connection and
  // the year toolbar share the top row, in that order, and the grid gets the full width below them, since its Drikke/
  // Mad/I alt columns need the room. Betalte udgifter (irrelevant to bar
  // tallying) is hidden entirely.
  if (budgetStregMode) {
    await stregMadEnsureLoaded();
    const top = el('div', 'budget-columns streg-top');
    root.appendChild(top);
    renderStregPricesCard(top);
    top.appendChild(buildStregConnectCard());
    renderYearToolbar(top);
    renderStregSheetCard(root);
    return;
  }

  // Budget + right column (the year toolbar above Afventende udlæg) sit
  // side by side, Betalte udgifter below.
  const cols = el('div', 'budget-columns');
  root.appendChild(cols);
  renderBudgetSheet(cols);
  const rightCol = el('div', 'budget-col-right');
  cols.appendChild(rightCol);
  renderYearToolbar(rightCol);
  renderPendingSection(rightCol);
  renderPaidSection(root);
  budgetSyncPendingColumnHeight();
}

// CSS Grid's align-items:stretch only stretches the *shorter* row item up to
// the row's own height — it doesn't cap the *taller* one, so an unbounded
// list on either side would otherwise dictate the whole row's height,
// growing past (and dragging along) the other column instead of scrolling
// internally within it. In normal mode, Budget (bounded by its own category
// count) is the reference and Afventende udlæg's own request list is capped
// to match it via max-height + overflow-y:auto (css/budget.css), since that
// list can be arbitrarily long.
//
// Streg mode deliberately does none of this — both the grid and Priser
// just size to their own natural content with no cap/scroll and no attempt
// to match each other's height, by product decision (there's no Afventende
// udlæg-style unbounded list on either side worth capping, and no Betalte
// udgifter row below to make the two columns ending at different heights
// look inconsistent).
//
// Skipped below the mobile breakpoint, where .budget-columns collapses to
// one stacked column and every card sizes to its own content instead
// (css/budget.css's own mobile block already resets .budget-scroll-wrap's
// own max-height there, but the inline style set here at a wider viewport
// would otherwise outrank it).
function budgetSyncPendingColumnHeight() {
  if (budgetStregMode) return;
  const colRight = document.querySelector('.budget-col-right');
  const sheetCard = document.querySelector('.budget-sheet-card');
  if (!colRight || !sheetCard) return;
  const mobile = window.innerWidth <= 719;

  // Budget (bounded) is the reference; Afventende udlæg's own request list
  // is sized to match it exactly — a fixed height, not just a max-height
  // cap, so a short (or empty) list still pads out to end flush with
  // Budget's own bottom edge instead of just being capped-but-shorter; a
  // genuinely longer list still scrolls internally via the same element's
  // overflow-y:auto (css/budget.css). renderPendingSection() always wraps
  // its content in .budget-scroll-wrap, even the empty-state message, so
  // this always finds one to size.
  const scrollWrap = colRight.querySelector(':scope > .card > .budget-scroll-wrap');
  if (!scrollWrap) return;
  if (mobile) { scrollWrap.style.height = ''; return; }
  const sheetHeight = sheetCard.getBoundingClientRect().height;
  const consumedAbove = scrollWrap.getBoundingClientRect().top - colRight.getBoundingClientRect().top;
  // Same fix as above: the card containing scrollWrap (.budget-col-pending)
  // has its own bottom padding after it, which colRight's total height
  // includes but consumedAbove doesn't capture.
  const parentCard = scrollWrap.parentElement;
  const bottomPadding = parentCard ? (parseFloat(getComputedStyle(parentCard).paddingBottom) || 0) : 0;
  scrollWrap.style.height = Math.max(sheetHeight - consumedAbove - bottomPadding, 0) + 'px';
}

window.addEventListener('resize', budgetSyncPendingColumnHeight);
// A first synchronous measurement, taken right after the admin view's DOM is
// built, can land before the browser's text/form-control layout has fully
// settled — even with no custom @font-face, document.fonts.ready still only
// resolves once that has happened, and re-running the sync then is what
// site.js's own siteUpdateHeaderFit relies on for the exact same reason.
// Without this, Afventende udlæg's cap could freeze ~10-20px short of
// Budget's real height until something else (e.g. a window resize)
// happened to recompute it.
if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => budgetSyncPendingColumnHeight());
}

// ── Admin: year toolbar (which budget is shown/active) ──
function budgetYearLabel(budgetId) {
  const entry = budgetYearsList.find((y) => y.budgetId === budgetId);
  return entry ? entry.label : String(budgetId);
}

function renderYearToolbar(container) {
  const card = el('section', 'card budget-year-toolbar');

  // No budget exists yet at all (brand-new deploy) — nothing to view yet.
  // Creating/activating the first budget now happens from Koordinator's own
  // Budget card (js/koordinator.js's openKoordBudgetEditor), not here.
  // Deliberately keyed off budgetYearsList, not budgetActiveId — the latter
  // can legitimately be null while budgets still exist (the active one was
  // just deleted), in which case the full toolbar below should render, just
  // showing "Intet valgt" for Aktivt budget rather than collapsing to this
  // reduced view.
  if (budgetYearsList.length === 0) {
    card.appendChild(el('p', 'budget-intro', 'Intet budget oprettet endnu.'));
    container.appendChild(card);
    return;
  }

  const row = el('div', 'budget-year-row');

  const viewWrap = el('div', 'budget-year-field');
  viewWrap.appendChild(el('label', null, 'Viser budget for:'));
  const yearOptions = budgetYearsList
    .slice()
    .sort((a, b) => b.year - a.year || String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((y) => ({ value: y.budgetId, label: y.label }));
  const yearSelect = siteCreateDropdownField(yearOptions, budgetViewId);
  yearSelect.classList.add('site-toolbar-control');
  yearSelect.addEventListener('change', () => {
    const id = yearSelect.value;
    if (id && id !== budgetViewId) {
      budgetSetViewId(id);
      loadAndRenderAdmin(document.getElementById('budget-root'));
    }
  });
  viewWrap.appendChild(yearSelect);
  row.appendChild(viewWrap);

  const activeWrap = el('div', 'budget-year-field');
  activeWrap.appendChild(el('span', 'budget-year-active-label', 'Aktivt budget:'));
  const activeLabel = budgetActiveId != null ? budgetYearLabel(budgetActiveId) : 'Intet valgt';
  activeWrap.appendChild(el('span', 'budget-year-active-value', activeLabel));
  row.appendChild(activeWrap);

  card.appendChild(row);

  container.appendChild(card);
}

// ── Admin: delete an entire budget (irreversible) ────────
// Two-step confirmation per explicit request: step 1 spells out exactly
// what's about to be lost (and flags it more strongly if it's the active
// budget), step 2 is a plain final "are you sure?" — mirrors the shared
// narrow-confirm style already used for openExpenseDeleteConfirm/
// openExpenseRemoveConfirm, just chained twice.
function openDeleteYearWarning(root) {
  const id = budgetViewId;
  const entry = budgetYearsList.find((y) => y.budgetId === id);
  const year = entry ? entry.year : null;
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Slet budget');
  modal.classList.add('budget-confirm-modal');

  let text = `Dette sletter budgettet "${budgetYearLabel(id)}" (${year}) permanent: alle planlagte beløb, ` +
    'afventende udlæg, betalte udgifter og kvitteringsbilleder for dette budget går tabt og kan ikke gendannes.';
  if (id === budgetActiveId) {
    text += ' Dette er det AKTIVE budget; slettes det, kan revyster ikke indsende udlæg, før et nyt budget aktiveres.';
  }
  form.appendChild(el('p', 'budget-intro', text));

  const cancelBtn = budgetPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);

  const continueBtn = budgetPillBtn('Fortsæt', 'site-btn-danger');
  continueBtn.addEventListener('click', () => {
    close();
    openDeleteYearConfirm(root, id);
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(continueBtn);
}

function openDeleteYearConfirm(root, id) {
  const { modal, form, error, actions, close } = siteOpenEditModal('');
  modal.classList.add('site-confirm-modal');
  const heading = modal.querySelector('h2');
  if (heading) heading.remove();

  form.appendChild(el('p', 'site-confirm-text', 'Er du sikker?'));

  const cancelBtn = budgetPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);

  const confirmBtn = budgetPillBtn('Slet', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await budgetApi('budget_delete_year', { budgetId: id });
    if (result.ok) {
      close();
      // Let the next load resolve to whatever's active — or, if the budget
      // just deleted was itself active, loadAndRenderAdmin's own fallback
      // picks the most recent remaining budget (or the bootstrap state, if
      // that was the last one left).
      budgetSetViewId(null);
      loadAndRenderAdmin(root);
    } else {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
    }
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// Re-read + re-render after a mutation. Any unsaved budget-sheet edits are
// flushed first so a reload triggered by an expense/request action doesn't
// discard the planned/income numbers the admin was in the middle of typing.
async function reloadAdmin(root) {
  await saveBudgetSheetIfDirty();
  // Skip the "Henter budgetdata …" loading placeholder here: showing it would
  // briefly empty #budget-root while the re-fetch is in flight, shrinking the
  // page and making the browser scroll back to the top, then jump back down
  // once the real content lands — a visible flash on every gendan/slet.
  // Leaving the (still-current) old content in place until the new content
  // is ready to swap in synchronously avoids that entirely; the scrollTo
  // below is just a defensive fallback in case the new content is shorter.
  const scrollY = window.scrollY;
  await loadAndRenderAdmin(root, { showLoading: false });
  window.scrollTo(0, scrollY);
}

// ── Budget sheet (planned per category + income; spent/balance derived) ──
// `budgetSheet` holds live references to the current sheet's DOM so autosave
// and the totals recompute can read/update it without a full re-render.
let budgetSheet = null;
let budgetSheetSnapshot = null;
let budgetSheetTimersReady = false;
// Toggled by the sheet's own Rediger/Annuller button — see buildBudgetSheetCard.
let budgetCategoriesEditMode = false;

function computeSpentByCategory() {
  const map = {};
  budgetState.expenses.forEach((e) => {
    if (e.deleted) return;
    const k = e.category;
    map[k] = (map[k] || 0) + (Number(e.amount) || 0);
  });
  return map;
}

// Sibling of computeSpentByCategory, one level down — sums each non-deleted
// expense's own subBreakdown (see budget_approve/budget_expense_add/
// budget_expense_update server-side) per subcategory key, across every
// category (subBreakdown keys are already globally unique, so no per-
// category scoping is needed here). A pre-existing expense with no
// subBreakdown at all (predates this feature, or its category never had
// subcategories) simply contributes nothing, same "orphaned/absent data is
// just ignored" posture used everywhere else on this page.
function computeSpentBySubcategory() {
  const map = {};
  budgetState.expenses.forEach((e) => {
    if (e.deleted) return;
    Object.entries(e.subBreakdown || {}).forEach(([k, v]) => {
      map[k] = (map[k] || 0) + (Number(v) || 0);
    });
  });
  return map;
}

// Snapshot-diff dirty check (mirrors manus.js's manusIsDirty/manusLastSavedSnapshot
// pattern) rather than a one-way flag, so manually reverting a typed value back to
// its last-saved amount flips the status back to "Gemt" instead of staying dirty.
function budgetIsSheetDirty() {
  // No live planned/income-amount inputs exist while structurally editing
  // categories (Planlagt is replaced by Bilagskode, income amounts go
  // read-only) — autosave/beforeunload simply have nothing to track then.
  if (budgetCategoriesEditMode || budgetReadOnly()) return false;
  return !!budgetSheet && JSON.stringify(collectSheetPayload()) !== budgetSheetSnapshot;
}

function budgetRefreshSheetStatus() {
  if (!budgetSheet) return;
  const dirty = budgetIsSheetDirty();
  budgetSheet.status.textContent = dirty ? 'Ikke gemt' : 'Gemt';
  budgetSheet.status.className = dirty ? 'site-save-status dirty' : 'site-save-status';
}

function nowHhmm() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderBudgetSheet(container) {
  const card = buildBudgetSheetCard();
  container.appendChild(card);
  ensureBudgetSheetTimers(container);
}

// Builds the whole Budget card, in one of two modes:
// - Normal: Kategori (static) / Planlagt (editable) / Brugt / Rest, income
//   rows with an editable amount — the routine day-to-day sheet.
// - budgetCategoriesEditMode: Kategori (editable) / Bilagskode (editable,
//   locked once a paid expense exists under that key) / Brugt / delete "✕",
//   draggable rows, plus an add-row; income rows go name-editable + a
//   read-only amount + delete. Toggled by the Rediger/Annuller button — a
//   pure client-side re-render (card.replaceWith), no server round trip
//   just to flip the mode. "Gem" is dual-purpose: it saves the sheet
//   (budget_save_sheet) in normal mode, or the category draft
//   (budget_categories_save) in edit mode.
function buildBudgetSheetCard() {
  const card = el('section', 'card budget-sheet-card');
  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Budget'));
  const status = el('span', 'site-save-status', 'Gemt');
  if (!budgetReadOnly()) head.appendChild(status);
  card.appendChild(head);

  let categoryDrafts = null;
  if (budgetCategoriesEditMode) {
    budgetSheet = null;
    categoryDrafts = buildCategoryEditSection(card, status);
  } else {
    const refs = buildNormalSheetSection(card);
    budgetSheet = { ...refs, status };
  }

  if (budgetReadOnly()) {
    updateSheetTotals();
    return card;
  }

  const saveBar = el('div', 'budget-save-bar');
  const deleteYearBtn = el('button', 'site-btn-danger', 'Slet');
  deleteYearBtn.type = 'button';
  deleteYearBtn.addEventListener('click', () => openDeleteYearWarning(document.getElementById('budget-root')));
  saveBar.appendChild(deleteYearBtn);

  const editBudgetBtn = el('button', 'site-btn-warm budget-edit-btn', budgetCategoriesEditMode ? 'Annuller' : 'Rediger');
  editBudgetBtn.type = 'button';
  editBudgetBtn.addEventListener('click', () => {
    // Toggling off with unsaved edits simply discards them — the draft
    // lives only inside this card's closure, so a fresh render pulls
    // straight from budgetState.categories again.
    budgetCategoriesEditMode = !budgetCategoriesEditMode;
    const newCard = buildBudgetSheetCard();
    card.replaceWith(newCard);
    // The card's own height just changed (Rediger mode's row count/shape
    // differs from the normal sheet's) — resync Afventende udlæg's capped
    // height (see budgetSyncPendingColumnHeight) so it doesn't keep
    // whatever height matched the pre-toggle card.
    budgetSyncPendingColumnHeight();
  });
  saveBar.appendChild(editBudgetBtn);

  const saveBtn = el('button', 'site-btn-success', 'Gem');
  saveBtn.type = 'button';
  if (budgetCategoriesEditMode) {
    saveBtn.addEventListener('click', () => saveCategoryEdits(saveBtn, status, categoryDrafts));
  } else {
    budgetSheet.saveBtn = saveBtn;
    saveBtn.addEventListener('click', () => saveBudgetSheet());
  }
  saveBar.appendChild(saveBtn);
  card.appendChild(saveBar);

  if (!budgetCategoriesEditMode) {
    budgetSheetSnapshot = JSON.stringify(collectSheetPayload());
    updateSheetTotals();
  }

  return card;
}

// Normal-mode content (table + income list + net row). Returns the DOM refs
// budgetSheet needs for live totals/dirty-tracking.
function buildNormalSheetSection(card) {
  const spent = computeSpentByCategory();
  const spentSub = computeSpentBySubcategory();
  const plannedInputs = {};
  const restCells = {};
  // Only populated for a category that has subcategories — the read-only
  // element showing its Planlagt as the live sum of its own subcategories'
  // inputs (kept in sync by updateSheetTotals on every keystroke).
  const parentPlannedDisplays = {};

  const tableWrap = el('div', 'budget-table-wrap');
  const table = el('table', 'budget-table budget-sheet-table');
  const thead = el('thead');
  const htr = el('tr');
  ['Kategori', 'Planlagt', 'Brugt', 'Rest'].forEach((h) => htr.appendChild(el('th', null, h)));
  thead.appendChild(htr);
  table.appendChild(thead);

  const tbody = el('tbody');
  budgetSheetExpenseCategories().forEach((c) => {
    const subs = c.subcategories || [];
    const tr = el('tr');
    tr.appendChild(el('td', null, c.label));

    const pTd = el('td', 'budget-td-num');
    if (subs.length > 0) {
      // No longer directly editable once a category has subcategories —
      // each subcategory gets its own Planlagt field below, and this is
      // just their live sum (see updateSheetTotals).
      const display = el('span', 'budget-plan-locked');
      display.title = 'Planlagt fordeles nu på underkategorier nedenfor';
      parentPlannedDisplays[c.key] = display;
      pTd.appendChild(display);
    } else {
      const inp = el('input', 'site-inline-field budget-plan-input');
      inp.type = 'text';
      inp.inputMode = 'decimal';
      inp.placeholder = '0';
      const pv = budgetState.budget.planned[c.key];
      if (pv != null && pv !== '') inp.value = String(pv).replace('.', ',');
      inp.addEventListener('input', () => { budgetRefreshSheetStatus(); updateSheetTotals(); });
      plannedInputs[c.key] = budgetReadOnly() ? budgetReadOnlyAmount(inp) : inp;
      pTd.appendChild(plannedInputs[c.key]);
    }
    tr.appendChild(pTd);

    // Brugt/Rest at the category level always reflect the FULL flat spend
    // (expenses.json's own `category` field, regardless of any
    // subBreakdown) — spending is still tracked as one lump per expense,
    // never re-summed from subBreakdown here, so this is unaffected by
    // whether the category has subcategories.
    tr.appendChild(el('td', 'budget-td-num budget-brugt-cell', formatKr(spent[c.key] || 0)));

    const rTd = el('td', 'budget-td-num budget-rest-cell');
    restCells[c.key] = rTd;
    tr.appendChild(rTd);

    tbody.appendChild(tr);

    subs.forEach((sub) => {
      const subTr = el('tr', 'budget-subrow');
      subTr.appendChild(el('td', 'budget-subrow-label', sub.label));

      const subPTd = el('td', 'budget-td-num');
      const subInp = el('input', 'site-inline-field budget-plan-input');
      subInp.type = 'text';
      subInp.inputMode = 'decimal';
      subInp.placeholder = '0';
      const subPv = budgetState.budget.planned[sub.key];
      if (subPv != null && subPv !== '') subInp.value = String(subPv).replace('.', ',');
      subInp.addEventListener('input', () => { budgetRefreshSheetStatus(); updateSheetTotals(); });
      plannedInputs[sub.key] = budgetReadOnly() ? budgetReadOnlyAmount(subInp) : subInp;
      subPTd.appendChild(plannedInputs[sub.key]);
      subTr.appendChild(subPTd);

      // Unlike the parent, a subcategory's own Brugt/Rest ARE derived from
      // subBreakdown (computeSpentBySubcategory) — the one place spending
      // is actually attributed to a sub-key at all.
      subTr.appendChild(el('td', 'budget-td-num budget-brugt-cell', formatKr(spentSub[sub.key] || 0)));

      const subRTd = el('td', 'budget-td-num budget-rest-cell');
      restCells[sub.key] = subRTd;
      subTr.appendChild(subRTd);

      tbody.appendChild(subTr);
    });
  });
  table.appendChild(tbody);

  const tfoot = el('tfoot');
  const ftr = el('tr', 'budget-sheet-total');
  ftr.appendChild(el('td', null, 'I alt'));
  const totalPlannedCell = el('td', 'budget-td-num');
  const totalBrugtCell = el('td', 'budget-td-num');
  const totalRestCell = el('td', 'budget-td-num');
  ftr.appendChild(totalPlannedCell);
  ftr.appendChild(totalBrugtCell);
  ftr.appendChild(totalRestCell);
  tfoot.appendChild(ftr);
  table.appendChild(tfoot);

  tableWrap.appendChild(table);
  card.appendChild(tableWrap);

  const incomeHead = el('div', 'budget-subhead');
  incomeHead.appendChild(el('h3', null, 'Indtægter'));
  const incomeTotalCell = el('span', 'budget-amount', formatKr(0));
  incomeHead.appendChild(incomeTotalCell);
  card.appendChild(incomeHead);

  const incomeList = el('div', 'budget-income-list');
  card.appendChild(incomeList);

  const incomeRows = [];
  const storedIncome = budgetState.budget.income || [];
  budgetState.categories.income.forEach((def) => {
    // `x.id` fallback: pre-existing stored rows from before categories
    // became per-year data used `id` (always 'billetsalg'/'andet') with no
    // `key` — the lazy-seeded default categories reuse those exact strings
    // as their keys, so this always resolves correctly with no migration.
    const stored = storedIncome.find((x) => x && (x.key === def.key || x.id === def.key)) || {};
    incomeList.appendChild(buildIncomeRow(def, stored, incomeRows));
  });

  const netRow = el('div', 'budget-net-row');
  netRow.appendChild(el('span', null, 'Resultat (indtægter − brugt)'));
  const netCell = el('span', 'budget-net-value');
  netRow.appendChild(netCell);
  card.appendChild(netRow);

  return {
    plannedInputs, restCells, spent, spentSub, parentPlannedDisplays, incomeList, incomeRows,
    totalPlannedCell, totalBrugtCell, totalRestCell, incomeTotalCell, netCell,
  };
}

// Which income rows have their comment open, by key. In memory only, so a
// re-render (save, reload after an expense action) keeps them open.
const budgetIncomeOpen = new Set();

// One Indtægter line: a collapse toggle (name) with the amount beside it;
// expanding shows a free-text comment, saved with the rest of the sheet.
// While collapsed, a filled-in comment shows as a muted one-line preview.
function buildIncomeRow(def, stored, incomeRows) {
  const item = el('div', 'budget-income-item');
  const row = el('div', 'budget-income-row');
  item.appendChild(row);

  const noteBody = el('div', 'budget-income-note');
  const titleEl = el('span', 'budget-income-title');
  titleEl.appendChild(el('span', 'budget-income-name', def.label));
  const preview = el('span', 'budget-income-note-preview');
  titleEl.appendChild(preview);
  const storedNote = typeof stored.note === 'string' ? stored.note : '';
  const paintPreview = (text) => { preview.textContent = text.trim().replace(/\s+/g, ' '); };
  paintPreview(storedNote);

  const { heading } = siteCollapseHeading('div', titleEl, {
    open: budgetIncomeOpen.has(def.key),
    body: noteBody,
    className: 'budget-income-toggle',
    onToggle: (open) => {
      if (open) budgetIncomeOpen.add(def.key);
      else budgetIncomeOpen.delete(def.key);
      budgetSyncPendingColumnHeight();
    },
  });
  row.appendChild(heading);

  let noteField;
  if (budgetReadOnly()) {
    noteField = el('p', storedNote ? 'budget-income-note-text' : 'site-empty', storedNote || 'Ingen kommentar');
    noteField.value = storedNote;
  } else {
    noteField = el('textarea', 'site-inline-field budget-income-note-input');
    noteField.rows = 2;
    noteField.placeholder = 'Skriv en kommentar';
    noteField.setAttribute('aria-label', `Kommentar til ${def.label}`);
    noteField.value = storedNote;
    noteField.addEventListener('input', () => {
      paintPreview(noteField.value);
      budgetRefreshSheetStatus();
    });
  }
  noteBody.appendChild(noteField);
  item.appendChild(noteBody);

  const amountInput = el('input', 'site-inline-field budget-income-amount');
  amountInput.type = 'text';
  amountInput.inputMode = 'decimal';
  amountInput.placeholder = '0';
  const amt = stored.amount;
  if (amt != null && amt !== '') amountInput.value = String(amt).replace('.', ',');
  amountInput.addEventListener('input', () => { budgetRefreshSheetStatus(); updateSheetTotals(); });
  const amountField = budgetReadOnly() ? budgetReadOnlyAmount(amountInput) : amountInput;
  row.appendChild(amountField);

  incomeRows.push({ key: def.key, amountInput: amountField, noteInput: noteField });
  return item;
}

function updateSheetTotals() {
  if (!budgetSheet) return;
  let totalPlanned = 0;
  let totalBrugt = 0;
  budgetSheetExpenseCategories().forEach((c) => {
    const subs = c.subcategories || [];
    const brugt = budgetSheet.spent[c.key] || 0;
    let planned;
    if (subs.length > 0) {
      // The parent's own Planlagt no longer has an input of its own — it's
      // the live sum of its subcategories', which also each get their own
      // Rest cell here (their Brugt is a fixed value already rendered).
      planned = 0;
      subs.forEach((sub) => {
        const subPlanned = parseAmount(budgetSheet.plannedInputs[sub.key].value) || 0;
        planned += subPlanned;
        const subBrugt = budgetSheet.spentSub[sub.key] || 0;
        const subRest = subPlanned - subBrugt;
        const subCell = budgetSheet.restCells[sub.key];
        subCell.textContent = formatKr(subRest);
        subCell.classList.toggle('budget-negative', subRest < 0);
      });
      const display = budgetSheet.parentPlannedDisplays[c.key];
      if (display) display.textContent = formatKr(planned);
    } else {
      planned = parseAmount(budgetSheet.plannedInputs[c.key].value) || 0;
    }
    const rest = planned - brugt;
    totalPlanned += planned;
    // Only the category-level Brugt (never a subcategory's own) feeds the
    // grand total — a subcategory's Brugt is a finer breakdown of the same
    // money already counted here, not additional spend.
    totalBrugt += brugt;
    const cell = budgetSheet.restCells[c.key];
    cell.textContent = formatKr(rest);
    cell.classList.toggle('budget-negative', rest < 0);
  });
  budgetSheet.totalPlannedCell.textContent = formatKr(totalPlanned);
  budgetSheet.totalBrugtCell.textContent = formatKr(totalBrugt);
  budgetSheet.totalRestCell.textContent = formatKr(totalPlanned - totalBrugt);
  budgetSheet.totalRestCell.classList.toggle('budget-negative', totalPlanned - totalBrugt < 0);

  let totalIncome = 0;
  budgetSheet.incomeRows.forEach((r) => { totalIncome += parseAmount(r.amountInput.value) || 0; });
  budgetSheet.incomeTotalCell.textContent = formatKr(totalIncome);
  const net = totalIncome - totalBrugt;
  budgetSheet.netCell.textContent = formatKr(net);
  budgetSheet.netCell.classList.toggle('budget-negative', net < 0);
}

// Collect the current sheet values into the payload shape.
function collectSheetPayload() {
  const planned = {};
  budgetSheetExpenseCategories().forEach((c) => {
    // A category with subcategories never gets its own `planned` entry —
    // only its subcategories' own keys do (see budget_save_sheet's
    // matching server-side validation, which accepts both key shapes in
    // this same flat map).
    const keys = (c.subcategories && c.subcategories.length > 0) ? c.subcategories.map((s) => s.key) : [c.key];
    keys.forEach((key) => {
      const input = budgetSheet.plannedInputs[key];
      if (!input) return;
      const raw = input.value.trim();
      if (raw !== '') {
        const v = parseAmount(raw);
        if (Number.isFinite(v) && v >= 0) planned[key] = v;
      }
    });
  });
  const income = budgetSheet.incomeRows.map((r) => {
    const amount = parseAmount(r.amountInput.value);
    const line = { key: r.key, amount: Number.isFinite(amount) && amount >= 0 ? amount : 0 };
    // Same trim-and-drop-empty rule as budget_save_sheet, so the dirty
    // snapshot matches what the server stores.
    const note = String(r.noteInput.value || '').trim();
    if (note) line.note = note;
    return line;
  });
  return { planned, income, budgetId: budgetViewId };
}

async function saveBudgetSheet() {
  if (!budgetSheet) return { ok: false };
  const payload = collectSheetPayload();
  // Disable immediately so the click reads as registered right away — same
  // instant feedback as Manus's Gem button (manusSaveMain) disabling itself
  // for the duration of its own save.
  if (budgetSheet.saveBtn) budgetSheet.saveBtn.disabled = true;
  budgetSheet.status.textContent = 'Gemmer …';
  budgetSheet.status.className = 'site-save-status';
  const result = await budgetApi('budget_save_sheet', payload);
  if (budgetSheet.saveBtn) budgetSheet.saveBtn.disabled = false;
  if (result.ok) {
    budgetSheetSnapshot = JSON.stringify(payload);
    budgetState.budget = { planned: payload.planned, income: payload.income };
    budgetSheet.status.textContent = 'Gemt kl. ' + nowHhmm();
    budgetSheet.status.className = 'site-save-status';
    // Same bottom-of-page confirmation banner as Manus's "Manus gemt" toast.
    siteShowToast('Budget gemt');
  } else if (result.message) {
    budgetSheet.status.textContent = result.message;
    budgetSheet.status.className = 'site-save-status error';
  } else {
    // Cancelled password prompt — leave dirty, no scary message.
    budgetSheet.status.textContent = 'Ikke gemt';
    budgetSheet.status.className = 'site-save-status dirty';
  }
  return result;
}

async function saveBudgetSheetIfDirty() {
  if (budgetSheet && budgetIsSheetDirty()) await saveBudgetSheet();
}

// Register the 15-minute autosave interval and the unsaved-changes guard once.
function ensureBudgetSheetTimers(root) {
  if (budgetSheetTimersReady || budgetReadOnly()) return;
  budgetSheetTimersReady = true;
  setInterval(() => { if (budgetIsSheetDirty()) saveBudgetSheet(); }, 15 * 60 * 1000);
  siteRegisterUnsavedCheck(() => budgetIsSheetDirty() || stregSavesPending > 0);
  // Also covers Stregregnskab's per-row auto-saves still on their way.
  window.addEventListener('beforeunload', (e) => {
    if (budgetIsSheetDirty() || stregSavesPending > 0) { e.preventDefault(); e.returnValue = ''; }
  });
}

// A native drag lets the browser snapshot the dragged element itself as
// the drag image, which for a <tr> (buildCategoryEditSection's rows) can't
// be rasterized outside its <table> at all, and even for a plain row reads
// as "the whole row, inputs and all" rather than a clean preview. Every
// draggable list on the site now routes through one shared, off-screen
// (not display:none — that would keep it from being paintable) <div>
// instead, restyled with just the dragged item's own label right before
// dragstart calls setDragImage on it — see forms.js's formsGetDragImageEl
// for the page this pattern originated on.
function budgetGetDragImageEl() {
  let ghost = document.getElementById('budget-drag-image');
  if (!ghost) {
    ghost = document.createElement('div');
    ghost.id = 'budget-drag-image';
    ghost.className = 'budget-drag-image';
    document.body.appendChild(ghost);
  }
  return ghost;
}

// Mirrors wiki.js's wikiWireDropHighlight / manus.js's wireDropHighlight —
// duplicated here per the site's per-page convention (see CLAUDE.md):
// counting dragenter/dragleave pairs (rather than toggling straight off
// dragover/dragleave) avoids the highlight flickering as the pointer
// crosses child element boundaries.
function budgetWireDropHighlight(rowEl, onDrop) {
  let depth = 0;
  rowEl.addEventListener('dragenter', (e) => {
    e.preventDefault();
    depth++;
    rowEl.classList.add('budget-drop-target');
  });
  rowEl.addEventListener('dragover', (e) => { e.preventDefault(); }); // required for 'drop' to fire
  rowEl.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) rowEl.classList.remove('budget-drop-target');
  });
  rowEl.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    rowEl.classList.remove('budget-drop-target');
    onDrop();
  });
}

// Splices `item` out of `draft` and reinserts it just before `beforeItem`
// (or at the end if `beforeItem` is falsy) — mirrors wiki.js's
// moveDraftItem/manus.js's manusMoveRow, adapted to array-of-objects
// identity instead of an id lookup since a brand-new draft row has no key
// yet to look up by.
function budgetMoveDraftItem(draft, item, beforeItem, rerender) {
  const idx = draft.indexOf(item);
  if (idx === -1) return;
  draft.splice(idx, 1);
  const beforeIdx = beforeItem ? draft.indexOf(beforeItem) : -1;
  if (beforeIdx === -1) draft.push(item);
  else draft.splice(beforeIdx, 0, item);
  rerender();
}

// ── Admin: category structure editing (Rediger toggle on the sheet) ──────
// Turns the Budget card into an editable form in place, deliberately kept as
// close to the normal-mode layout as possible — the same Kategori/
// Bilagslabel(/Planlagt)/Brugt/Rest columns, at the same widths, text edited
// in place rather than via a separate form. Kategori becomes name-editable,
// Planlagt is replaced by an editable Bilagslabel (receipt-shortening)
// column locked once a paid expense exists under that key, Rest is shown
// read-only (against the last-saved Planlagt figure, since Planlagt itself
// isn't editable here), and a trailing 5th column holds a "✕" that deletes
// a row — blocked (via the same bottom banner used site-wide,
// siteShowToast) under the identical "already in use" condition as the
// Bilagslabel lock. Rows are draggable to reorder (mirrors Aktfordeling's
// drag-and-drop in manus.js) via the row itself, not a dedicated handle
// column. Indtægter rows get the same name-editable + delete treatment, with
// amount shown read-only (structure editing only — amounts stay editable in
// the normal view) and deletion blocked whenever an amount is already on
// record. Both lists grow via a small "+" below the last row rather than a
// separate add-row form, seeding a fresh row with placeholder-ish default
// text ("name"/"bilag") ready to be typed over.
function buildCategoryEditSection(card, status) {
  // Each item's own subcategories array is deep-cloned too (not just
  // shallow `{...c}`) — otherwise the draft would share array references
  // with budgetState.categories.expense and mutate live state before Gem.
  // `_expanded` is a client-only UI flag (never sent to the server, see
  // saveCategoryEdits/refreshCategoryDirtyStatus below) tracking whether
  // that row's sub-list is currently shown — always starts closed, per the
  // toggle-arrow's own "closed by default" behavior.
  const draftExpense = budgetState.categories.expense.map((c) => ({
    ...c,
    subcategories: (c.subcategories || []).map((s) => ({ ...s })),
    _expanded: false,
  }));
  const draftIncome = budgetState.categories.income.map((c) => ({ ...c }));
  const spent = computeSpentByCategory();
  const planned = budgetState.budget.planned || {};
  const storedIncome = budgetState.budget.income || [];

  // Keys with ≥1 non-deleted paid expense in this year — the single
  // condition shared by both the Bilagslabel lock and the delete block.
  const paidCategoryKeys = new Set(
    budgetState.expenses.filter((e) => !e.deleted).map((e) => e.category)
  );
  // Sub-category keys with ≥1 non-deleted paid expense whose subBreakdown
  // references them — the same delete-block condition, one level down.
  const paidSubcategoryKeys = new Set();
  budgetState.expenses.forEach((e) => {
    if (e.deleted) return;
    Object.keys(e.subBreakdown || {}).forEach((k) => paidSubcategoryKeys.add(k));
  });

  // Lowercase, not uppercase — this is what actually ends up written on a
  // receipt, per explicit design feedback.
  function sanitizeAbbrev(raw) {
    return String(raw || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
  }

  // Focuses and selects the name field of the just-added last row, so typing
  // immediately overwrites the "name"/"bilag" default text.
  function focusLastRowInput(container, selector) {
    const input = container.lastElementChild && container.lastElementChild.querySelector(selector);
    if (input) { input.focus(); input.select(); }
  }

  // Snapshot-diff dirty check against the categories as they were when this
  // section was opened (mirrors budgetIsSheetDirty's approach for the
  // normal-mode sheet) — called after every draft mutation (typing,
  // add/remove, drag reorder) so the Gemt/Ikke-gemt flag in the card head
  // actually tracks category edits instead of just sitting on whatever it
  // said before Rediger was opened.
  const categorySnapshot = JSON.stringify({
    expense: budgetState.categories.expense,
    income: budgetState.categories.income,
  });
  function refreshCategoryDirtyStatus() {
    // Strip _expanded via a replacer — merely toggling a chevron open/
    // closed must never flip the Gemt/Ikke-gemt status on its own.
    const replacer = (k, v) => (k === '_expanded' ? undefined : v);
    const dirty = JSON.stringify({ expense: draftExpense, income: draftIncome }, replacer) !== categorySnapshot;
    status.textContent = dirty ? 'Ikke gemt' : 'Gemt';
    status.className = dirty ? 'site-save-status dirty' : 'site-save-status';
  }

  const tableWrap = el('div', 'budget-table-wrap');
  const table = el('table', 'budget-table budget-sheet-table-editing');
  const thead = el('thead');
  const htr = el('tr');
  ['Kategori', 'Bilagslabel', 'Brugt', 'Rest', ''].forEach((h) => htr.appendChild(el('th', null, h)));
  thead.appendChild(htr);
  table.appendChild(thead);
  const tbody = el('tbody');
  table.appendChild(tbody);
  tableWrap.appendChild(table);
  card.appendChild(tableWrap);

  let dragItem = null;

  // The nested sub-category list shown below a category row once its own
  // chevron is expanded — a small live draft on item.subcategories,
  // add/rename/reorder/delete via the same generic helpers/conventions as
  // the top-level list itself (budgetWireDropHighlight/budgetMoveDraftItem,
  // .budget-manage-add-plus, a styled delete confirm), just scoped one
  // level down and rendered as a single colspan'd <tr> rather than its own
  // table (so it never disturbs the outer table's column widths).
  function renderSubcategoryRow(item) {
    const wrapTr = el('tr', 'budget-subcat-wrap-tr');
    const wrapTd = el('td');
    wrapTd.colSpan = 5;

    const list = el('div', 'budget-subcat-list');
    let subDragItem = null;

    function renderSubList() {
      list.textContent = '';
      item.subcategories.forEach((sub) => {
        const row = el('div', 'budget-manage-row budget-subcat-row');
        row.draggable = true;
        row.addEventListener('dragstart', (e) => {
          subDragItem = sub;
          e.dataTransfer.effectAllowed = 'move';
          const ghost = budgetGetDragImageEl();
          ghost.textContent = sub.label;
          e.dataTransfer.setDragImage(ghost, 12, 16);
        });
        row.addEventListener('dragend', () => row.classList.remove('budget-drop-target'));
        budgetWireDropHighlight(row, () => {
          if (subDragItem && subDragItem !== sub) {
            budgetMoveDraftItem(item.subcategories, subDragItem, sub, renderSubList);
            refreshCategoryDirtyStatus();
          }
        });

        const input = el('input', 'site-inline-field budget-manage-text-input');
        input.type = 'text';
        input.value = sub.label;
        input.addEventListener('input', () => { sub.label = input.value; refreshCategoryDirtyStatus(); });
        row.appendChild(input);

        const removeBtn = el('button', 'site-icon-btn site-icon-btn-danger budget-manage-remove-btn', '✕');
        removeBtn.type = 'button';
        removeBtn.title = 'Fjern underkategori';
        removeBtn.addEventListener('click', () => {
          if (sub.key && paidSubcategoryKeys.has(sub.key)) {
            siteShowToast('Kan ikke slette underkategori. Der findes allerede en betalt udgift fordelt hertil.');
            return;
          }
          budgetOpenDeleteSubcategoryConfirm(sub, async () => {
            const idx = item.subcategories.indexOf(sub);
            if (idx !== -1) item.subcategories.splice(idx, 1);
            renderSubList();
            refreshCategoryDirtyStatus();
            return { ok: true };
          });
        });
        row.appendChild(removeBtn);

        list.appendChild(row);
      });

      // Same drop-tail recipe as the outer list — a per-row-only drop
      // target can only ever insert *before* that row.
      const tailRow = el('div', 'budget-subcat-drop-tail');
      budgetWireDropHighlight(tailRow, () => {
        if (subDragItem) {
          budgetMoveDraftItem(item.subcategories, subDragItem, null, renderSubList);
          refreshCategoryDirtyStatus();
        }
      });
      list.appendChild(tailRow);
    }
    renderSubList();
    wrapTd.appendChild(list);

    const addBtn = el('button', 'site-icon-btn site-add-plus site-add-center', '+');
    addBtn.type = 'button';
    addBtn.title = 'Tilføj underkategori';
    addBtn.addEventListener('click', () => {
      item.subcategories.push({ key: null, label: 'navn' });
      renderSubList();
      refreshCategoryDirtyStatus();
      // Find the just-added row's own input directly (not via
      // focusLastRowInput/lastElementChild — the trailing drop-tail div is
      // always the list's actual last child).
      const inputs = list.querySelectorAll('.budget-manage-text-input');
      const lastInput = inputs[inputs.length - 1];
      if (lastInput) { lastInput.focus(); lastInput.select(); }
    });
    wrapTd.appendChild(addBtn);

    wrapTr.appendChild(wrapTd);
    return wrapTr;
  }

  function renderExpenseRows() {
    tbody.textContent = '';
    draftExpense.forEach((item) => {
      const tr = el('tr', 'budget-manage-tr');
      tr.draggable = true;
      tr.addEventListener('dragstart', (e) => {
        dragItem = item;
        e.dataTransfer.effectAllowed = 'move';
        const ghost = budgetGetDragImageEl();
        ghost.textContent = item.label;
        e.dataTransfer.setDragImage(ghost, 12, 16);
      });
      tr.addEventListener('dragend', () => tr.classList.remove('budget-drop-target'));
      budgetWireDropHighlight(tr, () => {
        if (dragItem && dragItem !== item) {
          budgetMoveDraftItem(draftExpense, dragItem, item, renderExpenseRows);
          refreshCategoryDirtyStatus();
          budgetSyncPendingColumnHeight();
        }
      });

      const nameTd = el('td');
      const nameRow = el('div', 'budget-manage-name-row');
      // Every category gets a chevron in edit mode (even one with no
      // subcategories yet) — expanding an empty one is how a first
      // subcategory gets added. Never shown for Stregnskab, which can
      // never carry subcategories (it already has its own separate
      // drink-type breakdown via Stregregnskab).
      if (item.key !== budgetStregCategoryKey()) {
        const chevronBtn = el('button', 'site-collapse site-collapse-icon budget-manage-subcat-toggle');
        chevronBtn.appendChild(el('span', 'site-chevron', '▾'));
        chevronBtn.setAttribute('aria-expanded', item._expanded ? 'true' : 'false');
        chevronBtn.type = 'button';
        chevronBtn.title = 'Underkategorier';
        chevronBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          item._expanded = !item._expanded;
          renderExpenseRows();
        });
        nameRow.appendChild(chevronBtn);
      }
      const nameInput = el('input', 'site-inline-field budget-manage-text-input');
      nameInput.type = 'text';
      nameInput.value = item.label;
      nameInput.addEventListener('input', () => { item.label = nameInput.value; refreshCategoryDirtyStatus(); });
      nameRow.appendChild(nameInput);
      nameTd.appendChild(nameRow);
      tr.appendChild(nameTd);

      const bilagTd = el('td');
      const bilagInput = el('input', 'site-inline-field budget-manage-text-input budget-manage-bilag-input');
      bilagInput.type = 'text';
      bilagInput.maxLength = 20;
      bilagInput.value = item.abbrev;
      const locked = !!item.key && paidCategoryKeys.has(item.key);
      if (locked) {
        bilagInput.readOnly = true;
        bilagInput.classList.add('budget-manage-input-locked');
        bilagInput.title = 'Låst. Der findes allerede en betalt udgift i denne kategori';
        bilagInput.addEventListener('click', () => {
          siteShowToast('Kan ikke ændre bilagslabel. Der findes allerede en betalt udgift i denne kategori.');
        });
      } else {
        bilagInput.addEventListener('input', () => {
          bilagInput.value = sanitizeAbbrev(bilagInput.value);
          item.abbrev = bilagInput.value;
          refreshCategoryDirtyStatus();
        });
      }
      bilagTd.appendChild(bilagInput);
      tr.appendChild(bilagTd);

      const brugtVal = (item.key && spent[item.key]) || 0;
      tr.appendChild(el('td', 'budget-td-num budget-brugt-cell', formatKr(brugtVal)));

      const plannedVal = (item.key && planned[item.key]) || 0;
      const restVal = plannedVal - brugtVal;
      const restTd = el('td', 'budget-td-num', formatKr(restVal));
      restTd.classList.toggle('budget-negative', restVal < 0);
      tr.appendChild(restTd);

      const removeTd = el('td', 'budget-td-remove');
      const removeBtn = el('button', 'site-icon-btn site-icon-btn-danger budget-manage-remove-btn', '✕');
      removeBtn.type = 'button';
      removeBtn.title = 'Fjern kategori';
      removeBtn.addEventListener('click', () => {
        if (item.key === budgetStregCategoryKey()) {
          siteShowToast('Kategorien "Stregnskab" kan ikke slettes. Den er koblet til stregregnskabet.');
          return;
        }
        if (item.key && paidCategoryKeys.has(item.key)) {
          siteShowToast('Kan ikke slette kategori. Der findes allerede en betalt udgift i denne kategori.');
          return;
        }
        const idx = draftExpense.indexOf(item);
        if (idx !== -1) draftExpense.splice(idx, 1);
        renderExpenseRows();
        refreshCategoryDirtyStatus();
        budgetSyncPendingColumnHeight();
      });
      removeTd.appendChild(removeBtn);
      tr.appendChild(removeTd);

      tbody.appendChild(tr);
      if (item._expanded) tbody.appendChild(renderSubcategoryRow(item));
    });

    // A per-row-only drop target can only ever insert *before* that row —
    // this trailing spacer is the only way to drop a category after the
    // last one, same drop-tail recipe as wiki.js's/manus.js's own
    // reorderable lists.
    const tailRow = el('tr', 'budget-manage-drop-tail-row');
    const tailCell = el('td');
    tailCell.colSpan = 5;
    tailRow.appendChild(tailCell);
    budgetWireDropHighlight(tailRow, () => {
      if (dragItem) {
        budgetMoveDraftItem(draftExpense, dragItem, null, renderExpenseRows);
        refreshCategoryDirtyStatus();
        budgetSyncPendingColumnHeight();
      }
    });
    tbody.appendChild(tailRow);
  }
  renderExpenseRows();

  const expenseAddBtn = el('button', 'site-icon-btn site-add-plus site-add-center', '+');
  expenseAddBtn.type = 'button';
  expenseAddBtn.title = 'Tilføj kategori';
  expenseAddBtn.addEventListener('click', () => {
    draftExpense.push({ key: null, label: 'name', abbrev: sanitizeAbbrev('bilag') });
    renderExpenseRows();
    refreshCategoryDirtyStatus();
    budgetSyncPendingColumnHeight();
    focusLastRowInput(tbody, '.budget-manage-text-input');
  });
  card.appendChild(expenseAddBtn);

  const incomeHead = el('div', 'budget-subhead');
  incomeHead.appendChild(el('h3', null, 'Indtægter'));
  card.appendChild(incomeHead);

  const incomeList = el('div', 'budget-income-list');
  card.appendChild(incomeList);

  function renderIncomeRows() {
    incomeList.textContent = '';
    draftIncome.forEach((item) => {
      const row = el('div', 'budget-manage-row');

      const nameInput = el('input', 'site-inline-field budget-manage-text-input');
      nameInput.type = 'text';
      nameInput.value = item.label;
      nameInput.addEventListener('input', () => { item.label = nameInput.value; refreshCategoryDirtyStatus(); });
      row.appendChild(nameInput);

      const stored = item.key ? storedIncome.find((x) => x && (x.key === item.key || x.id === item.key)) : null;
      const amount = stored && stored.amount != null ? Number(stored.amount) || 0 : 0;
      row.appendChild(el('span', 'budget-income-amount-readonly', formatKr(amount)));

      const removeBtn = el('button', 'site-icon-btn site-icon-btn-danger budget-manage-remove-btn', '✕');
      removeBtn.type = 'button';
      removeBtn.title = 'Fjern indtægt';
      removeBtn.addEventListener('click', () => {
        if (amount) {
          siteShowToast('Kan ikke slette indtægt. Der er allerede angivet et beløb.');
          return;
        }
        const idx = draftIncome.indexOf(item);
        if (idx !== -1) draftIncome.splice(idx, 1);
        renderIncomeRows();
        refreshCategoryDirtyStatus();
        budgetSyncPendingColumnHeight();
      });
      row.appendChild(removeBtn);

      incomeList.appendChild(row);
    });
  }
  renderIncomeRows();

  const incomeAddBtn = el('button', 'site-icon-btn site-add-plus site-add-center', '+');
  incomeAddBtn.type = 'button';
  incomeAddBtn.title = 'Tilføj indtægt';
  incomeAddBtn.addEventListener('click', () => {
    draftIncome.push({ key: null, label: 'name' });
    renderIncomeRows();
    refreshCategoryDirtyStatus();
    budgetSyncPendingColumnHeight();
    focusLastRowInput(incomeList, '.budget-manage-text-input');
  });
  card.appendChild(incomeAddBtn);

  refreshCategoryDirtyStatus();
  return { draftExpense, draftIncome };
}

// Styled "Er du sikker?" confirm for removing a sub-category from the
// draft — mirrors stregOpenDeleteCategoryConfirm's shape (built on
// siteOpenEditModal, its auto <h2> stripped and replaced with a plain
// confirm question + a fixed "can't be undone" caveat) but the actual
// removal + dirty-status refresh happens in the caller's onConfirm, since
// this is a pure in-memory draft edit (no server round trip here — Gem is
// what actually persists it).
function budgetOpenDeleteSubcategoryConfirm(sub, onConfirm) {
  const { modal, form, error, actions, close } = siteOpenEditModal('');
  modal.classList.add('site-confirm-modal');
  const heading = modal.querySelector('h2');
  if (heading) heading.remove();

  form.appendChild(el('p', 'site-confirm-text',
    sub.label ? `Fjern "${sub.label}"?` : 'Fjern denne underkategori?'));
  form.appendChild(el('p', 'budget-intro', 'Dette kan ikke fortrydes.'));

  const cancelBtn = budgetPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);

  const confirmBtn = budgetPillBtn('Fjern', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await onConfirm();
    if (!result.ok) {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
      return;
    }
    close();
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

async function saveCategoryEdits(saveBtn, status, categoryDrafts) {
  const { draftExpense, draftIncome } = categoryDrafts;
  if (draftExpense.length === 0) {
    status.textContent = 'Der skal være mindst én udgiftskategori.';
    status.className = 'site-save-status error';
    return;
  }
  if (draftIncome.length === 0) {
    status.textContent = 'Der skal være mindst én indtægt.';
    status.className = 'site-save-status error';
    return;
  }
  if (draftExpense.some((c) => !c.label.trim() || !c.abbrev.trim())) {
    status.textContent = 'Udfyld navn og bilagskode for hver kategori.';
    status.className = 'site-save-status error';
    return;
  }
  if (draftExpense.some((c) => (c.subcategories || []).some((s) => !s.label.trim()))) {
    status.textContent = 'Udfyld navn for hver underkategori.';
    status.className = 'site-save-status error';
    return;
  }
  if (draftIncome.some((c) => !c.label.trim())) {
    status.textContent = 'Udfyld navn for hver indtægt.';
    status.className = 'site-save-status error';
    return;
  }
  saveBtn.disabled = true;
  status.textContent = 'Gemmer …';
  status.className = 'site-save-status';
  const result = await budgetApi('budget_categories_save', {
    budgetId: budgetViewId,
    expense: draftExpense.map((c) => ({
      key: c.key || undefined,
      label: c.label.trim(),
      abbrev: c.abbrev.trim(),
      subcategories: (c.subcategories || []).map((s) => ({ key: s.key || undefined, label: s.label.trim() })),
    })),
    income: draftIncome.map((c) => ({ key: c.key || undefined, label: c.label.trim() })),
  });
  if (result.ok) {
    budgetCategoriesEditMode = false;
    siteShowToast('Kategorier gemt');
    reloadAdmin(document.getElementById('budget-root'));
  } else {
    saveBtn.disabled = false;
    status.textContent = result.message || 'Kunne ikke gemme kategorierne.';
    status.className = 'site-save-status error';
  }
}

// Base order is time-of-upload, oldest first — but requests are first
// grouped by phone number (the stable per-person key; a name can vary in
// spelling — e.g. "Carl" vs "Carl J" — so the phone number, not the name,
// is what actually identifies the group) so a later request from someone
// who already has one pending collapses into the same section entry as
// their earlier one instead of being scattered far below it, since these
// get paid back together in one transfer. A group's position in the list
// follows its OLDEST member's createdAt (keeping the original
// queue-fairness ordering), which is what "moves up" a later same-phone
// request — it jumps out of its own chronological slot to join its group
// earlier in the list; members within a group stay oldest-first. Returns
// the groups themselves — renderPendingSection renders every group (even a
// lone request) as one collapsible section via buildPendingGroup, so the
// list is uniformly "one section per phone number" rather than special-
// casing the single-request case.
function budgetGroupRequestsByPhone(requests) {
  const groups = new Map();
  requests.forEach((req) => {
    const key = req.phone || '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(req);
  });
  const byCreatedAt = (a, b) => String(a.createdAt).localeCompare(String(b.createdAt));
  const groupList = [];
  groups.forEach((members) => {
    members.sort(byCreatedAt);
    groupList.push({ anchor: members[0].createdAt, members });
  });
  groupList.sort((a, b) => String(a.anchor).localeCompare(String(b.anchor)));
  return groupList;
}

function renderPendingSection(container) {
  const card = el('section', 'card budget-col-pending');
  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Afventende udlæg'));
  head.appendChild(el('span', 'budget-count', String(budgetState.requests.length)));
  card.appendChild(head);

  // Always wrapped in .budget-scroll-wrap, even the empty-state message —
  // budgetSyncPendingColumnHeight() sizes this element to match Budget's
  // own height exactly (so the two cards always end flush), and needs one
  // to find regardless of request count. The list itself scrolls
  // internally so the column never grows past the Budget card.
  const scrollWrap = el('div', 'budget-scroll-wrap');
  if (budgetState.requests.length === 0) {
    scrollWrap.appendChild(el('p', 'budget-intro', 'Ingen afventende udlæg lige nu.'));
  } else {
    const root = document.getElementById('budget-root');
    const list = el('div', 'budget-list');
    budgetGroupRequestsByPhone(budgetState.requests).forEach((group, index) => {
      list.appendChild(buildPendingGroup(root, group.members, { defaultOpen: index === 0 }));
    });
    scrollWrap.appendChild(list);
  }
  card.appendChild(scrollWrap);
  container.appendChild(card);
}

// The shared inner content of one request — its category/amount/receipt-icon
// top line, optional comment, and its own Godkend/Rediger/Afvis row — one
// row inside a phone-number group (buildPendingGroup), so a single request
// is always approvable/editable/rejectable on its own regardless of how
// many others share its phone number. Name/phone are never repeated per row
// — the group header above already states them once.
// True once a Stregnskab-category request's stregBreakdown fully accounts
// for its amount (all keys still valid current streg categories, sum
// within 1 øre of req.amount) — gates the Godkend button, mirroring
// budget_approve's own server-side check. A stale key (a drink type
// deleted since the breakdown was saved) doesn't count toward the sum,
// same "orphaned key" posture as the rest of this feature.
function stregBreakdownIsComplete(req) {
  const breakdown = req.stregBreakdown || {};
  const stregKeys = new Set(stregState.categories.map((c) => c.key));
  const sum = Object.entries(breakdown).reduce(
    (s, [k, v]) => (stregKeys.has(k) ? s + (Number(v) || 0) : s), 0
  );
  return Object.keys(breakdown).length > 0 && Math.abs(sum - (Number(req.amount) || 0)) <= 0.01;
}

// Sibling of stregBreakdownIsComplete, generalized to any OTHER category
// that has its own admin-defined subcategories (categories.json) instead
// of Stregnskab's own drink types — same completeness rule (every key
// still a valid current subcategory, sum within 1 øre of req.amount),
// mirroring budget_approve's own server-side check for this mechanism.
function subBreakdownIsComplete(req, categories) {
  const def = (categories || []).find((c) => c.key === req.category);
  const subKeys = new Set(((def && def.subcategories) || []).map((s) => s.key));
  if (subKeys.size === 0) return true;
  const breakdown = req.subBreakdown || {};
  const sum = Object.entries(breakdown).reduce(
    (s, [k, v]) => (subKeys.has(k) ? s + (Number(v) || 0) : s), 0
  );
  return Object.keys(breakdown).length > 0 && Math.abs(sum - (Number(req.amount) || 0)) <= 0.01;
}

// Combines the two breakdown mechanisms above behind one check — a request
// is gated by at most one of them (Stregnskab's own, or a general
// category's own), never both — so call sites don't each have to duplicate
// the is-streg/has-subs branching themselves.
function budgetRequestNeedsBreakdown(req) {
  if (req.category === budgetStregCategoryKey()) {
    return { required: true, complete: stregBreakdownIsComplete(req) };
  }
  const def = budgetState.categories.expense.find((c) => c.key === req.category);
  const hasSubs = !!(def && def.subcategories && def.subcategories.length > 0);
  if (!hasSubs) return { required: false, complete: true };
  return { required: true, complete: subBreakdownIsComplete(req, budgetState.categories.expense) };
}

function buildPendingRowContent(root, req) {
  const wrap = el('div', 'budget-item-content');
  const isOrphan = !budgetCategoryIsValid(req.category, budgetState.categories.expense);
  const breakdown = budgetRequestNeedsBreakdown(req);
  const breakdownIncomplete = breakdown.required && !breakdown.complete;

  const top = el('div', 'budget-item-top');
  const topLeft = el('span', 'budget-item-top-left');
  topLeft.appendChild(el('span', 'budget-badge' + (isOrphan ? ' budget-badge-orphan' : ''),
    isOrphan ? '⚠ Ingen kategori' : budgetCategoryLabel(req.category, budgetState.categories.expense)));
  topLeft.appendChild(el('span', 'budget-amount', formatKr(req.amount)));
  if (breakdownIncomplete && !isOrphan) {
    const warnBadge = el('span', 'budget-badge budget-badge-orphan', '⚠');
    budgetWireIconTooltip(warnBadge, req.category === budgetStregCategoryKey()
      ? 'Fordel beløb på drikkevarer' : 'Fordel beløb på underkategorier');
    topLeft.appendChild(warnBadge);
  }
  top.appendChild(topLeft);
  if (req.receiptFile) top.appendChild(budgetReceiptIconBtn(req.receiptFile));
  wrap.appendChild(top);

  if (req.comment) wrap.appendChild(el('div', 'budget-item-note', req.comment));
  if (isOrphan) {
    wrap.appendChild(el('div', 'budget-item-note budget-orphan-note', budgetReadOnly()
      ? 'Kategorien findes ikke længere.'
      : 'Kategorien findes ikke længere. Vælg en ny under "Rediger" før dette udlæg kan godkendes.'));
  }
  if (budgetReadOnly()) return wrap;

  const actions = el('div', 'budget-item-actions');
  const approveBtn = el('button', 'site-icon-btn budget-icon-btn budget-act-approve');
  approveBtn.type = 'button';
  budgetWireIconTooltip(approveBtn, 'Godkend');
  approveBtn.disabled = isOrphan || breakdownIncomplete;
  approveBtn.appendChild(budgetCheckIcon());
  approveBtn.addEventListener('click', () => openApproveModal(root, req));
  const editBtn = el('button', 'site-icon-btn budget-icon-btn budget-act-edit');
  editBtn.type = 'button';
  budgetWireIconTooltip(editBtn, 'Rediger');
  editBtn.appendChild(budgetPencilIcon());
  editBtn.addEventListener('click', () => openRequestEditModal(root, req));
  const splitBtn = el('button', 'site-icon-btn budget-icon-btn budget-act-edit');
  splitBtn.type = 'button';
  budgetWireIconTooltip(splitBtn, 'Split');
  splitBtn.appendChild(budgetSplitIcon());
  splitBtn.addEventListener('click', () => openSplitRequestModal(root, req));
  const rejectBtn = el('button', 'site-icon-btn budget-icon-btn budget-act-reject');
  rejectBtn.type = 'button';
  budgetWireIconTooltip(rejectBtn, 'Afvis');
  rejectBtn.appendChild(budgetXIcon());
  rejectBtn.addEventListener('click', () => rejectRequest(root, req));
  actions.appendChild(approveBtn);
  actions.appendChild(editBtn);
  actions.appendChild(splitBtn);
  actions.appendChild(rejectBtn);
  wrap.appendChild(actions);

  return wrap;
}

// One collapsible section per phone number — every pending request is shown
// this way, even a lone one, so the list is uniformly "one section per
// person" (a group of one still gets the same header + "Godkend alle",
// which is just a one-item batch there). The header's name is always the
// GROUP's oldest member's — the phone number is the real identity, and
// picking one consistent name (rather than e.g. showing whichever request
// happens to render) sidesteps spelling drift like "Carl" vs "Carl J."
// Only the first section in the list (index 0, the site-wide oldest-anchor
// convention) opens expanded; every other section starts collapsed.
function buildPendingGroup(root, members, { defaultOpen = false } = {}) {
  const group = el('div', 'budget-group' + (defaultOpen ? '' : ' budget-group-collapsed'));

  const header = el('div', 'budget-group-header');
  const summary = el('button', 'site-collapse budget-group-summary');
  summary.type = 'button';
  summary.setAttribute('aria-expanded', defaultOpen ? 'true' : 'false');
  summary.appendChild(el('span', 'site-chevron', '▾'));
  summary.appendChild(el('span', 'budget-group-title', `${members[0].name} · ${members[0].phone}`));
  summary.addEventListener('click', () => {
    const collapsed = group.classList.toggle('budget-group-collapsed');
    summary.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  });
  header.appendChild(summary);

  const approveAllBtn = el('button', 'btn-small budget-act-approve', 'Godkend alle');
  // Disabled if any member's category has since been deleted, or is a
  // Stregnskab request with a missing/incomplete drink-type breakdown —
  // approving the group would otherwise partially succeed and leave an
  // orphaned/unapprovable request behind, same as clicking Godkend on it
  // individually would.
  approveAllBtn.disabled = members.some((req) => {
    if (!budgetCategoryIsValid(req.category, budgetState.categories.expense)) return true;
    const b = budgetRequestNeedsBreakdown(req);
    return b.required && !b.complete;
  });
  approveAllBtn.addEventListener('click', () => openApproveAllModal(root, members));
  if (!budgetReadOnly()) header.appendChild(approveAllBtn);
  group.appendChild(header);

  const rows = el('div', 'budget-group-rows');
  members.forEach((req) => {
    const row = el('div', 'budget-group-row');
    row.appendChild(buildPendingRowContent(root, req));
    rows.appendChild(row);
  });
  group.appendChild(rows);

  return group;
}

// A square colored button for modal actions — see style.css's shared
// .site-btn-success/-danger/-warm for the styling (blue .site-btn-primary is reserved for Login/Archive; also used by every other
// page's modals). variant defaults to 'site-btn-warm' (e.g. Annuller).
function budgetPillBtn(label, variant) {
  const btn = el('button', variant || 'site-btn-warm', label);
  btn.type = 'button';
  return btn;
}

// Godkend is a confirmation, not an edit form (editing is what "Rediger" is
// for): just the request's details + Annuller/Betalt. The paid-out person is
// the submitter, and the expense date is the submission date.
function openApproveModal(root, req) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Godkend udlæg');
  modal.classList.add('budget-confirm-modal', 'site-confirm-modal');

  form.appendChild(el('p', 'budget-intro',
    `${budgetCategoryLabel(req.category, budgetState.categories.expense)} · ${formatKr(req.amount)} · ${req.name} · ${req.phone}`));

  if (req.comment && req.comment.trim()) {
    form.appendChild(el('p', 'budget-intro', `Kommentar: ${req.comment.trim()}`));
  }

  const confirmBtn = budgetPillBtn('Betalt', 'site-btn-success');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await budgetApi('budget_approve', {
      id: req.id,
      paidBy: req.name,
      settled: true,
      date: String(req.createdAt || '').slice(0, 10) || todayIso(),
      budgetId: budgetViewId,
    });
    if (result.ok) {
      close();
      reloadAdmin(document.getElementById('budget-root'));
    } else {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
    }
  });
  actions.appendChild(confirmBtn);
}

// Batch version of openApproveModal for one phone-number group: one line per
// request (category · amount only — no comments, this is meant as a quick
// recap before a single bank transfer, not a full review) plus the total
// amount actually being transferred to that person. Confirming approves
// every member sequentially against the existing single-request
// budget_approve action (each call's own date/paidBy still comes from that
// request, exactly as a normal one-by-one approval would) — there's no
// separate batch endpoint. A failure partway through stops there (whatever
// already succeeded stays approved, per this endpoint's usual re-run-safe
// posture) and reloads the view so the list reflects the true state rather
// than the stale pre-batch one.
function openApproveAllModal(root, members) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Godkend alle udlæg');
  modal.classList.add('budget-confirm-modal', 'site-confirm-modal');

  form.appendChild(el('p', 'budget-intro', `${members[0].name} · ${members[0].phone}`));

  const list = el('div', 'budget-approve-all-list');
  members.forEach((req) => {
    list.appendChild(el('div', 'budget-approve-all-line',
      `${budgetCategoryLabel(req.category, budgetState.categories.expense)} · ${formatKr(req.amount)}`));
  });
  form.appendChild(list);

  const total = members.reduce((sum, req) => sum + (Number(req.amount) || 0), 0);
  form.appendChild(el('p', 'budget-approve-all-total', `I alt at overføre: ${formatKr(total)}`));

  const confirmBtn = budgetPillBtn('Betalt', 'site-btn-success');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    for (const req of members) {
      const result = await budgetApi('budget_approve', {
        id: req.id,
        paidBy: req.name,
        settled: true,
        date: String(req.createdAt || '').slice(0, 10) || todayIso(),
        budgetId: budgetViewId,
      });
      if (!result.ok) {
        confirmBtn.disabled = false;
        if (result.message) error.textContent = result.message;
        // Whatever already succeeded in this loop is real and approved —
        // reflect that in the list behind the still-open modal, same as
        // the rest of the page would after any other successful save.
        reloadAdmin(root);
        return;
      }
    }
    close();
    reloadAdmin(root);
  });
  actions.appendChild(confirmBtn);
}

// Admin: edit a pending request (category may change; receipt stays put).
async function openRequestEditModal(root, req) {
  // The modal can be opened from Budget mode without Stregregnskab's own
  // data ever having loaded — needed below for the drink-type breakdown
  // table's row list.
  await stregEnsureLoaded();

  const { modal, form, error, actions, close } = siteOpenModalWithClose('Rediger udlæg');
  modal.classList.add('budget-approve-modal', 'budget-confirm-modal');

  // placeholder=true: if req.category was deleted since submission, it won't
  // match any option, so siteCreateDropdownField's own fallback renders it
  // as unselected ("Vælg") rather than silently matching nothing — forcing
  // the admin to explicitly pick a real category before Gem is enabled.
  const categorySelect = siteCreateDropdownField(
    budgetCategoryOptions(budgetState.categories.expense, true), req.category
  );
  form.appendChild(siteEditField('Kategori', categorySelect));

  const amountInput = el('input');
  amountInput.type = 'text';
  amountInput.inputMode = 'decimal';
  amountInput.value = String(req.amount).replace('.', ',');
  form.appendChild(siteEditField('Beløb (kr)', amountInput));

  const nameInput = el('input');
  nameInput.type = 'text';
  nameInput.value = req.name;
  form.appendChild(siteEditField('Navn', nameInput));

  const phoneInput = el('input');
  phoneInput.type = 'tel';
  phoneInput.value = req.phone;
  form.appendChild(siteEditField('Telefonnummer', phoneInput));

  // Only meaningful while Kategori is Stregnskab — a request under this
  // category can't be approved (budget_approve, server-side) until its
  // amount has been broken down by drink type; that breakdown is what lets
  // stregregnskab's own Priser card derive "Indkøb" (see
  // stregComputeIndkobByKey) instead of it being hand-typed. Visibility
  // toggles live off the Kategori dropdown, since it can be switched to/
  // from Stregnskab in this same modal before Gem.
  const breakdownDraft = { ...(req.stregBreakdown || {}) };
  const breakdownWrap = el('div', 'budget-streg-breakdown');
  const breakdownSumEl = el('div', 'budget-streg-breakdown-sum');

  function updateBreakdownSum() {
    const sum = Object.values(breakdownDraft).reduce((s, v) => s + (Number(v) || 0), 0);
    const amount = parseAmount(amountInput.value) || 0;
    breakdownSumEl.textContent = `Mangler at fordele: ${formatKr(amount - sum)}`;
    breakdownSumEl.classList.toggle('budget-negative', Math.abs(sum - amount) > 0.01);
  }

  function renderBreakdownRows() {
    const rows = el('div', 'budget-streg-breakdown-rows');
    stregState.categories.forEach((c) => {
      const row = el('div', 'budget-streg-breakdown-row');
      row.appendChild(el('span', 'budget-streg-breakdown-label', c.label));
      const input = el('input');
      input.type = 'text';
      input.inputMode = 'decimal';
      const existing = breakdownDraft[c.key];
      input.value = existing != null ? String(existing).replace('.', ',') : '';
      input.addEventListener('input', () => {
        breakdownDraft[c.key] = parseAmount(input.value) || 0;
        updateBreakdownSum();
      });
      row.appendChild(input);
      rows.appendChild(row);
    });
    breakdownWrap.textContent = '';
    breakdownWrap.appendChild(el('h3', 'budget-streg-breakdown-title', 'Fordeling af beløb'));
    breakdownWrap.appendChild(rows);
    breakdownWrap.appendChild(breakdownSumEl);
    updateBreakdownSum();
  }

  // Generalized sibling of the block above — shown instead whenever
  // Kategori has its own subcategories (categories.json), structurally the
  // same but sourcing rows from those instead of Stregregnskab's own drink
  // types, and sent back as subBreakdown instead of stregBreakdown. A
  // request has exactly one category, so at most one of the two blocks is
  // ever visible at once (see updateBreakdownVisibility).
  const subBreakdownDraft = { ...(req.subBreakdown || {}) };
  const subBreakdownWrap = el('div', 'budget-sub-breakdown');
  const subBreakdownSumEl = el('div', 'budget-sub-breakdown-sum');

  function currentSubcategories() {
    const def = budgetState.categories.expense.find((c) => c.key === categorySelect.value);
    return (def && def.subcategories) || [];
  }

  function updateSubBreakdownSum() {
    const sum = Object.values(subBreakdownDraft).reduce((s, v) => s + (Number(v) || 0), 0);
    const amount = parseAmount(amountInput.value) || 0;
    subBreakdownSumEl.textContent = `Mangler at fordele: ${formatKr(amount - sum)}`;
    subBreakdownSumEl.classList.toggle('budget-negative', Math.abs(sum - amount) > 0.01);
  }

  function renderSubBreakdownRows() {
    const rows = el('div', 'budget-sub-breakdown-rows');
    currentSubcategories().forEach((sub) => {
      const row = el('div', 'budget-sub-breakdown-row');
      row.appendChild(el('span', 'budget-sub-breakdown-label', sub.label));
      const input = el('input');
      input.type = 'text';
      input.inputMode = 'decimal';
      const existing = subBreakdownDraft[sub.key];
      input.value = existing != null ? String(existing).replace('.', ',') : '';
      input.addEventListener('input', () => {
        subBreakdownDraft[sub.key] = parseAmount(input.value) || 0;
        updateSubBreakdownSum();
      });
      row.appendChild(input);
      rows.appendChild(row);
    });
    subBreakdownWrap.textContent = '';
    subBreakdownWrap.appendChild(el('h3', 'budget-sub-breakdown-title', 'Fordeling af beløb'));
    subBreakdownWrap.appendChild(rows);
    subBreakdownWrap.appendChild(subBreakdownSumEl);
    updateSubBreakdownSum();
  }

  function updateBreakdownVisibility() {
    const isStreg = categorySelect.value === budgetStregCategoryKey();
    const subs = currentSubcategories();
    breakdownWrap.style.display = isStreg ? '' : 'none';
    subBreakdownWrap.style.display = (!isStreg && subs.length > 0) ? '' : 'none';
    if (!isStreg && subs.length > 0) renderSubBreakdownRows();
  }

  renderBreakdownRows();
  form.appendChild(breakdownWrap);
  renderSubBreakdownRows();
  form.appendChild(subBreakdownWrap);
  categorySelect.addEventListener('change', updateBreakdownVisibility);
  amountInput.addEventListener('input', () => { updateBreakdownSum(); updateSubBreakdownSum(); });
  updateBreakdownVisibility();

  const commentInput = el('textarea');
  commentInput.value = req.comment || '';
  form.appendChild(siteEditField('Kommentar', commentInput));

  const confirmBtn = budgetPillBtn('Gem', 'site-btn-warm');
  confirmBtn.addEventListener('click', async () => {
    const amount = parseAmount(amountInput.value);
    if (!categorySelect.value) { error.textContent = 'Vælg en kategori.'; return; }
    if (!(amount > 0)) { error.textContent = 'Angiv et gyldigt beløb.'; return; }
    if (!nameInput.value.trim()) { error.textContent = 'Angiv navn.'; return; }
    if (!phoneInput.value.trim()) { error.textContent = 'Angiv telefonnummer.'; return; }
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await budgetApi('budget_request_update', {
      id: req.id,
      category: categorySelect.value,
      amount,
      name: nameInput.value.trim(),
      phone: phoneInput.value.trim(),
      comment: commentInput.value.trim(),
      budgetId: budgetViewId,
      ...(categorySelect.value === budgetStregCategoryKey() ? { stregBreakdown: { ...breakdownDraft } } : {}),
      ...(currentSubcategories().length > 0 ? { subBreakdown: { ...subBreakdownDraft } } : {}),
    });
    if (result.ok) {
      close();
      reloadAdmin(root);
    } else {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
    }
  });
  actions.appendChild(confirmBtn);
}

// Admin: split a pending request into two — for a single receipt that
// actually covers more than one expense. The admin picks the new expense's
// own category and how much of the original amount belongs to it; that
// amount is subtracted from this request (left otherwise untouched — same
// name/phone/comment/receipt) and a new request is appended for the
// split-off amount and category, with its own copy of the receipt.
function openSplitRequestModal(root, req) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Split udlæg');
  modal.classList.add('budget-confirm-modal');

  form.appendChild(el('p', 'budget-intro',
    `Opret endnu et udlæg med samme kvittering som ${req.name} (${formatKr(req.amount)}).`));

  const categorySelect = siteCreateDropdownField(
    budgetCategoryOptions(budgetState.categories.expense, true), req.category
  );
  const amountInput = el('input');
  amountInput.type = 'text';
  amountInput.inputMode = 'decimal';

  const fieldRow = el('div', 'edit-field-row');
  fieldRow.appendChild(siteEditField('Kategori', categorySelect));
  fieldRow.appendChild(siteEditField('Beløb (kr)', amountInput));
  form.appendChild(fieldRow);

  const confirmBtn = budgetPillBtn('Split', 'site-btn-warm');
  confirmBtn.addEventListener('click', async () => {
    const amount = parseAmount(amountInput.value);
    if (!categorySelect.value) { error.textContent = 'Vælg en kategori.'; return; }
    if (!(amount > 0) || amount >= req.amount) {
      error.textContent = `Angiv et beløb mindre end ${formatKr(req.amount)}.`;
      return;
    }
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await budgetApi('budget_request_split', {
      id: req.id,
      budgetId: budgetViewId,
      category: categorySelect.value,
      amount,
    });
    if (result.ok) {
      close();
      reloadAdmin(root);
    } else {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
    }
  });
  actions.appendChild(confirmBtn);
}

function rejectRequest(root, req) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose(`Afvis ${req.name} (${formatKr(req.amount)})?`);
  modal.classList.add('budget-confirm-modal', 'site-confirm-modal');

  form.appendChild(el('p', 'budget-intro', 'Kvitteringen slettes.'));

  const confirmBtn = budgetPillBtn('Afvis', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await budgetApi('budget_request_reject', { id: req.id, budgetId: budgetViewId });
    if (result.ok) {
      close();
      reloadAdmin(root);
    } else {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
    }
  });
  actions.appendChild(confirmBtn);
}

function renderPaidSection(root) {
  const card = el('section', 'card');
  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Betalte udgifter'));
  if (!budgetReadOnly()) {
    const addBtn = el('button', 'btn-small', '＋ Tilføj udgift');
    addBtn.addEventListener('click', () => openExpenseAddModal(root));
    head.appendChild(addBtn);
  }
  card.appendChild(head);

  // Category filter ("shuffle through categories").
  const filterWrap = el('div', 'budget-filter');
  const filterSelect = siteCreateDropdownField(
    [{ value: 'alle', label: 'Alle kategorier' }, ...budgetCategoryOptions(budgetState.categories.expense, false)],
    budgetPaidFilter
  );
  filterSelect.addEventListener('change', () => {
    budgetPaidFilter = filterSelect.value;
    budgetPaidExpanded = false;
    renderPaidTable(tableWrap);
  });
  filterWrap.appendChild(el('label', null, 'Vis:'));
  filterWrap.appendChild(filterSelect);
  card.appendChild(filterWrap);

  const tableWrap = el('div', 'budget-table-wrap');
  card.appendChild(tableWrap);
  renderPaidTable(tableWrap);

  root.appendChild(card);
}

function renderPaidTable(wrap) {
  wrap.replaceChildren();
  const rows = budgetState.expenses
    .filter((e) => budgetPaidFilter === 'alle' || e.category === budgetPaidFilter)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));

  const visibleRows = budgetPaidExpanded ? rows : rows.slice(0, BUDGET_PAID_PAGE_SIZE);

  const table = el('table', 'budget-table budget-table-fixed');

  // A <colgroup> is the only reliable way to force N columns to genuinely
  // equal widths regardless of how long each one's own content happens to
  // be (a per-cell width:1% just shrinks each column to its own content,
  // which is the opposite of "equal") — paired with table-layout:fixed
  // (below) so these declared widths are authoritative rather than a mere
  // auto-layout hint content can still override.
  const colgroup = el('colgroup');
  for (let i = 0; i < 5; i++) colgroup.appendChild(el('col', 'budget-col-eq'));
  colgroup.appendChild(el('col'));
  colgroup.appendChild(el('col', 'budget-col-actions'));
  table.appendChild(colgroup);

  const thead = el('thead');
  const htr = el('tr');
  ['Bilag', 'Dato', 'Betalt', 'Beløb', 'Udlægsholder', 'Kommentar', '']
    .forEach((h) => htr.appendChild(el('th', null, h)));
  thead.appendChild(htr);
  table.appendChild(thead);

  const tbody = el('tbody');
  visibleRows.forEach((e) => {
    const tr = el('tr', e.deleted ? 'budget-row-deleted' : null);
    tr.appendChild(el('td', 'budget-td-narrow', e.bilag || '-'));
    tr.appendChild(el('td', 'budget-td-narrow', formatDaNumeric(String(e.date || '').slice(0, 10))));
    tr.appendChild(el('td', 'budget-td-narrow', formatDaNumeric(String(e.approvedAt || '').slice(0, 10))));
    tr.appendChild(el('td', 'budget-td-amount', formatKr(e.amount)));
    tr.appendChild(el('td', 'budget-td-narrow', e.paidBy || '-'));
    tr.appendChild(el('td', null, e.comment || ''));

    const actionsTd = el('td', 'budget-td-actions');
    const actionsWrap = el('span', 'budget-action-icons');
    if (e.receiptFile) {
      const viewBtn = el('button', 'site-icon-btn budget-icon-btn');
      viewBtn.type = 'button';
      viewBtn.setAttribute('aria-label', 'Se kvittering');
      viewBtn.appendChild(budgetPictureIcon());
      viewBtn.addEventListener('click', async () => {
        viewBtn.disabled = true;
        const url = await budgetFetchReceipt(e.receiptFile);
        viewBtn.disabled = false;
        if (url) window.open(url, '_blank');
      });
      actionsWrap.appendChild(viewBtn);
    }
    if (!budgetReadOnly()) {
      const editBtn = el('button', 'site-icon-btn budget-icon-btn');
      editBtn.type = 'button';
      editBtn.setAttribute('aria-label', 'Rediger udgift');
      editBtn.appendChild(budgetPencilIcon());
      editBtn.addEventListener('click', () => openExpenseEditModal(document.getElementById('budget-root'), e));
      actionsWrap.appendChild(editBtn);
    }
    actionsTd.appendChild(actionsWrap);
    tr.appendChild(actionsTd);

    tbody.appendChild(tr);
  });

  // Keep the section at its "10 entries" height even when a filter (or a
  // near-empty ledger) leaves fewer rows to show, so switching categories
  // doesn't make the card visibly collapse/grow — pad out with blank filler
  // rows rather than reserving height via a measured min-height, since the
  // real per-row height varies with wrapped Kommentar text anyway.
  if (!budgetPaidExpanded) {
    if (visibleRows.length === 0) {
      // Not .budget-intro (font-size 0.9rem vs. the table's own 0.85rem) —
      // that mismatch alone was enough to make this row noticeably taller
      // than the plain filler rows padding out the rest of the height.
      const emptyTr = el('tr');
      const emptyTd = el('td', 'budget-empty-msg', 'Ingen betalte udgifter i denne kategori endnu.');
      emptyTd.colSpan = 7;
      emptyTr.appendChild(emptyTd);
      tbody.appendChild(emptyTr);
    }
    const shown = Math.max(visibleRows.length, 1);
    for (let i = shown; i < BUDGET_PAID_PAGE_SIZE; i++) {
      const fillerTr = el('tr', 'budget-row-filler');
      for (let c = 0; c < 6; c++) fillerTr.appendChild(el('td', null, ' '));
      // A real row's height actually comes from its 1.8rem Se/Rediger icon
      // buttons, not from any of the text columns — a hidden same-size
      // placeholder here reproduces that height exactly, tracking
      // .budget-icon-btn automatically instead of hardcoding a pixel value.
      const actionsTd = el('td');
      const actionsWrap = el('span', 'budget-action-icons');
      const placeholder = el('span', 'site-icon-btn budget-icon-btn');
      placeholder.style.visibility = 'hidden';
      actionsWrap.appendChild(placeholder);
      actionsTd.appendChild(actionsWrap);
      fillerTr.appendChild(actionsTd);
      tbody.appendChild(fillerTr);
    }
  }

  table.appendChild(tbody);
  wrap.appendChild(table);

  if (rows.length > BUDGET_PAID_PAGE_SIZE) {
    const toggleWrap = el('div', 'budget-paid-toggle');
    const toggleBtn = el('button', 'btn-small',
      budgetPaidExpanded ? 'Vis færre' : `Vis alle (${rows.length})`);
    toggleBtn.type = 'button';
    toggleBtn.addEventListener('click', () => {
      budgetPaidExpanded = !budgetPaidExpanded;
      renderPaidTable(wrap);
    });
    toggleWrap.appendChild(toggleBtn);
    wrap.appendChild(toggleWrap);
  }
}

// Icon-only action buttons — used both by the paid-ledger table (Se/Rediger)
// and, below, the Afventende udlæg row actions (Godkend/Rediger/Split/
// Afvis) — matching calendar.js's cal-list-edit-btn pencil convention. See
// budget.css's .budget-icon-btn for the shared button chrome.
function budgetPencilIcon() {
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
  const body = document.createElementNS(svgNS, 'path');
  body.setAttribute('d', 'M10.5 2.5l3 3-8 8-3.4 0.9 0.9-3.4z');
  svg.appendChild(body);
  const tip = document.createElementNS(svgNS, 'path');
  tip.setAttribute('d', 'M9 4l3 3');
  svg.appendChild(tip);
  return svg;
}

function budgetCheckIcon() {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const check = document.createElementNS(svgNS, 'path');
  check.setAttribute('d', 'M3 8.5l3.3 3.3L13 4.5');
  svg.appendChild(check);
  return svg;
}

function budgetXIcon() {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  const cross = document.createElementNS(svgNS, 'path');
  cross.setAttribute('d', 'M4 4l8 8M12 4l-8 8');
  svg.appendChild(cross);
  return svg;
}

// A git-branch-style glyph — one trunk forking into two diverging paths as
// it goes up, with a node dot at the base and at each branch tip — reused
// here for "split one request into two" since there's no more literal
// stock icon for that.
function budgetSplitIcon() {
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
  const branches = document.createElementNS(svgNS, 'path');
  branches.setAttribute('d', 'M8 13.5V9M8 9L3.3 3.3M8 9l4.7-5.7');
  svg.appendChild(branches);
  [[8, 13.5], [3.3, 3.3], [12.7, 3.3]].forEach(([cx, cy]) => {
    const node = document.createElementNS(svgNS, 'circle');
    node.setAttribute('cx', String(cx));
    node.setAttribute('cy', String(cy));
    node.setAttribute('r', '1.2');
    node.setAttribute('fill', 'currentColor');
    node.setAttribute('stroke', 'none');
    svg.appendChild(node);
  });
  return svg;
}

function budgetPictureIcon() {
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
  const frame = document.createElementNS(svgNS, 'rect');
  frame.setAttribute('x', '2');
  frame.setAttribute('y', '3');
  frame.setAttribute('width', '12');
  frame.setAttribute('height', '10');
  frame.setAttribute('rx', '1.3');
  svg.appendChild(frame);
  const sun = document.createElementNS(svgNS, 'circle');
  sun.setAttribute('cx', '5.7');
  sun.setAttribute('cy', '6.7');
  sun.setAttribute('r', '0.9');
  sun.setAttribute('fill', 'currentColor');
  sun.setAttribute('stroke', 'none');
  svg.appendChild(sun);
  const mountains = document.createElementNS(svgNS, 'path');
  mountains.setAttribute('d', 'M2.7 12l3.4-3.6 2.3 2.2 2-2.4 2.9 3.3');
  svg.appendChild(mountains);
  return svg;
}

// ── Admin: add a direct expense (no revyst request) ──────────
function openExpenseAddModal(root) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Tilføj udgift');
  modal.classList.add('budget-approve-modal');

  const categorySelect = siteCreateDropdownField(
    budgetCategoryOptions(budgetState.categories.expense, true), ''
  );
  form.appendChild(siteEditField('Kategori', categorySelect));

  const amountInput = el('input');
  amountInput.type = 'text';
  amountInput.inputMode = 'decimal';
  amountInput.placeholder = 'fx 249,50';
  form.appendChild(siteEditField('Beløb (kr)', amountInput));

  const dateInput = siteCreateDateField(todayIso());
  form.appendChild(siteEditField('Dato', dateInput));

  const paidByInput = el('input');
  paidByInput.type = 'text';
  form.appendChild(siteEditField('Udlægsholder', paidByInput));

  const commentInput = el('textarea');
  commentInput.placeholder = 'valgfrit';
  form.appendChild(siteEditField('Kommentar', commentInput));

  const receiptInput = el('input', 'site-file-input');
  receiptInput.type = 'file';
  receiptInput.accept = 'image/*,application/pdf';
  form.appendChild(siteEditField('Kvittering (billede eller PDF, valgfrit)', receiptInput));

  // Breakdowns follow the selected category, like openExpenseEditModal:
  // Stregnskab needs the amount divided by drink type (that's what lets
  // Stregregnskab's Priser derive Indkøb, see stregComputeIndkobByKey), a
  // category with subcategories a split by subcategory. The server refuses a
  // direct add under either without a complete one (budget_expense_add).
  const stregBreakdownDraft = {};
  const stregBreakdownWrap = el('div', 'budget-streg-breakdown');
  const stregBreakdownSumEl = el('div', 'budget-streg-breakdown-sum');

  const subBreakdownDraft = {};
  const subBreakdownWrap = el('div', 'budget-sub-breakdown');
  const subBreakdownSumEl = el('div', 'budget-sub-breakdown-sum');

  function isStreg() {
    return categorySelect.value === budgetStregCategoryKey();
  }

  function currentSubcategories() {
    if (isStreg()) return [];
    const def = budgetState.categories.expense.find((c) => c.key === categorySelect.value);
    return (def && def.subcategories) || [];
  }

  function stregRows() {
    return (stregState && Array.isArray(stregState.categories)) ? stregState.categories : [];
  }

  // Only the keys that belong to the current list count (the draft can hold
  // values typed under a category picked earlier in this modal).
  function draftSum(draft, items) {
    return items.reduce((s, item) => s + (Number(draft[item.key]) || 0), 0);
  }

  function draftFor(draft, items) {
    const out = {};
    items.forEach((item) => {
      const v = Number(draft[item.key]) || 0;
      if (v > 0) out[item.key] = v;
    });
    return out;
  }

  function breakdownComplete(draft, items) {
    return Math.abs(draftSum(draft, items) - (parseAmount(amountInput.value) || 0)) <= 0.01;
  }

  function paintSum(sumEl, draft, items) {
    const amount = parseAmount(amountInput.value) || 0;
    const sum = draftSum(draft, items);
    sumEl.textContent = `Mangler at fordele: ${formatKr(amount - sum)}`;
    sumEl.classList.toggle('budget-negative', Math.abs(sum - amount) > 0.01);
  }

  function renderBreakdown(wrap, prefix, draft, items, sumEl) {
    const rows = el('div', `${prefix}-rows`);
    items.forEach((item) => {
      const row = el('div', `${prefix}-row`);
      row.appendChild(el('span', `${prefix}-label`, item.label));
      const input = el('input');
      input.type = 'text';
      input.inputMode = 'decimal';
      const existing = draft[item.key];
      input.value = existing != null ? String(existing).replace('.', ',') : '';
      input.addEventListener('input', () => {
        draft[item.key] = parseAmount(input.value) || 0;
        paintSum(sumEl, draft, items);
      });
      row.appendChild(input);
      rows.appendChild(row);
    });
    wrap.textContent = '';
    wrap.appendChild(el('h3', `${prefix}-title`, 'Fordeling af beløb'));
    wrap.appendChild(rows);
    wrap.appendChild(sumEl);
    paintSum(sumEl, draft, items);
  }

  function updateBreakdownVisibility() {
    const streg = isStreg();
    stregBreakdownWrap.style.display = streg ? '' : 'none';
    if (streg) renderBreakdown(stregBreakdownWrap, 'budget-streg-breakdown', stregBreakdownDraft, stregRows(), stregBreakdownSumEl);

    const subs = currentSubcategories();
    subBreakdownWrap.style.display = subs.length > 0 ? '' : 'none';
    if (subs.length > 0) renderBreakdown(subBreakdownWrap, 'budget-sub-breakdown', subBreakdownDraft, subs, subBreakdownSumEl);
  }

  form.appendChild(stregBreakdownWrap);
  form.appendChild(subBreakdownWrap);
  categorySelect.addEventListener('change', updateBreakdownVisibility);
  amountInput.addEventListener('input', () => {
    if (isStreg()) paintSum(stregBreakdownSumEl, stregBreakdownDraft, stregRows());
    const subs = currentSubcategories();
    if (subs.length > 0) paintSum(subBreakdownSumEl, subBreakdownDraft, subs);
  });
  updateBreakdownVisibility();

  const confirmBtn = budgetPillBtn('Tilføj', 'site-btn-success');
  confirmBtn.addEventListener('click', async () => {
    const amount = parseAmount(amountInput.value);
    if (!categorySelect.value) { error.textContent = 'Vælg en kategori.'; return; }
    if (!(amount > 0)) { error.textContent = 'Angiv et gyldigt beløb.'; return; }
    if (!paidByInput.value.trim()) { error.textContent = 'Angiv udlægsholder.'; return; }
    const subs = currentSubcategories();
    if (isStreg()) {
      if (stregRows().length === 0) { error.textContent = 'Stregregnskabet har ingen drikkevarer at fordele på.'; return; }
      if (!breakdownComplete(stregBreakdownDraft, stregRows())) { error.textContent = 'Fordel hele beløbet på drikkevarer.'; return; }
    }
    if (subs.length > 0 && !breakdownComplete(subBreakdownDraft, subs)) {
      error.textContent = 'Fordel hele beløbet på underkategorier.';
      return;
    }
    confirmBtn.disabled = true;
    error.textContent = '';
    let receiptBase64 = '';
    let receiptExt = '';
    const file = receiptInput.files && receiptInput.files[0];
    if (file) {
      try {
        const result = await receiptToBase64(file);
        if (result.size > 5 * 1024 * 1024) {
          confirmBtn.disabled = false;
          error.textContent = 'Filen er for stor (maks. 5 MB).';
          return;
        }
        receiptBase64 = result.base64;
        receiptExt = result.ext;
      } catch (e) {
        confirmBtn.disabled = false;
        error.textContent = 'Kunne ikke behandle filen. Prøv en anden.';
        return;
      }
    }
    const result = await budgetApi('budget_expense_add', {
      category: categorySelect.value,
      amount,
      date: dateInput.value || todayIso(),
      paidBy: paidByInput.value.trim(),
      settled: true,
      comment: commentInput.value.trim(),
      receiptBase64,
      receiptExt,
      budgetId: budgetViewId,
      ...(isStreg() ? { stregBreakdown: draftFor(stregBreakdownDraft, stregRows()) } : {}),
      ...(subs.length > 0 ? { subBreakdown: draftFor(subBreakdownDraft, subs) } : {}),
    });
    if (result.ok) {
      close();
      reloadAdmin(root);
    } else {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
    }
  });
  actions.appendChild(confirmBtn);
}

// ── Admin: edit a paid expense ───────────────────────────────
function openExpenseEditModal(root, exp) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Rediger udgift');
  modal.classList.add('budget-approve-modal', 'budget-confirm-modal');
  actions.classList.add('budget-expense-edit-actions');

  const summaryParts = [budgetCategoryLabel(exp.category, budgetState.categories.expense), formatKr(exp.amount), exp.paidBy || '-'];
  if (exp.phone) summaryParts.push(exp.phone);
  form.appendChild(el('p', 'budget-intro', summaryParts.join(' · ')));
  form.appendChild(el('p', 'budget-intro',
    `Bilag ${exp.bilag || '-'}`
    + ` · Indsendt ${formatDaNumeric(String(exp.date || '').slice(0, 10))}`
    + ` · Betalt ${formatDaNumeric(String(exp.approvedAt || '').slice(0, 10))}`));

  // A soft-deleted expense shows no editable fields — just its status and
  // Gendan/Fjern permanent, so restoring can never accidentally carry a
  // half-typed edit along with it.
  if (exp.deleted) {
    form.appendChild(el('p', 'budget-intro', 'Denne udgift er slettet og tæller ikke med i budgettet.'));

    const restoreBtn = budgetPillBtn('Gendan', 'site-btn-success');
    restoreBtn.addEventListener('click', async () => {
      restoreBtn.disabled = true;
      error.textContent = '';
      const result = await budgetApi('budget_expense_update', {
        id: exp.id,
        amount: exp.amount,
        date: String(exp.date || '').slice(0, 10) || todayIso(),
        paidBy: exp.paidBy || '',
        settled: true,
        comment: exp.comment || '',
        name: exp.name || '',
        phone: exp.phone || '',
        deleted: false,
        budgetId: budgetViewId,
      });
      if (result.ok) {
        close();
        reloadAdmin(root);
      } else {
        restoreBtn.disabled = false;
        if (result.message) error.textContent = result.message;
      }
    });

    const removeBtn = budgetPillBtn('Fjern', 'site-btn-danger');
    removeBtn.addEventListener('click', () => openExpenseRemoveConfirm(root, exp, close));

    actions.appendChild(removeBtn);
    actions.appendChild(restoreBtn);
    return;
  }

  // Kategori can be changed after approval (an expense approved under the
  // wrong category): the server gives it the next bilag number in the new
  // category and renames the receipt to match (budget_expense_update).
  const categorySelect = siteCreateDropdownField(
    budgetCategoryOptions(budgetState.categories.expense, false), exp.category
  );
  form.appendChild(siteEditField('Kategori', categorySelect));
  const categoryHint = el('p', 'site-hint budget-category-change-hint');
  form.appendChild(categoryHint);

  const amountInput = el('input');
  amountInput.type = 'text';
  amountInput.inputMode = 'decimal';
  amountInput.value = String(exp.amount).replace('.', ',');
  form.appendChild(siteEditField('Beløb (kr)', amountInput));

  const paidByInput = el('input');
  paidByInput.type = 'text';
  paidByInput.value = exp.paidBy || '';
  form.appendChild(siteEditField('Udlægsholder', paidByInput));

  const commentInput = el('textarea');
  commentInput.value = exp.comment || '';
  form.appendChild(siteEditField('Kommentar', commentInput));

  function categoryChanged() {
    return categorySelect.value !== exp.category;
  }

  // The bilag the expense would get in the chosen category: one more than the
  // highest ever used there, as the server computes it (budget_next_n_in;
  // lastN holds the numbers of expenses that have left the category).
  function previewBilag(key) {
    const def = budgetState.categories.expense.find((c) => c.key === key);
    const abbrev = (def && def.abbrev) || key;
    let maxN = Number(budgetState.lastN[key]) || 0;
    budgetState.expenses.forEach((x) => {
      if (x.category === key && Number(x.n) > maxN) maxN = Number(x.n);
    });
    return `${abbrev}_${maxN + 1}`;
  }

  // Breakdowns follow the selected category, like openRequestEditModal:
  // Stregnskab needs a split by drink type, a category with subcategories a
  // split by subcategory. The drink-type split is only asked for when moving
  // an expense INTO Stregnskab (an existing Stregnskab expense keeps the one
  // it got at approval).
  const stregBreakdownDraft = {};
  const stregBreakdownWrap = el('div', 'budget-streg-breakdown');
  const stregBreakdownSumEl = el('div', 'budget-streg-breakdown-sum');

  const subBreakdownDraft = { ...(exp.subBreakdown || {}) };
  const subBreakdownWrap = el('div', 'budget-sub-breakdown');
  const subBreakdownSumEl = el('div', 'budget-sub-breakdown-sum');

  function needsStregBreakdown() {
    return categoryChanged() && categorySelect.value === budgetStregCategoryKey();
  }

  function currentSubcategories() {
    if (categorySelect.value === budgetStregCategoryKey()) return [];
    const def = budgetState.categories.expense.find((c) => c.key === categorySelect.value);
    return (def && def.subcategories) || [];
  }

  function stregRows() {
    return (stregState && Array.isArray(stregState.categories)) ? stregState.categories : [];
  }

  // Only the keys that belong to the current list count (the draft can hold
  // values typed under a category picked earlier in this modal).
  function draftSum(draft, items) {
    return items.reduce((s, item) => s + (Number(draft[item.key]) || 0), 0);
  }

  function draftFor(draft, items) {
    const out = {};
    items.forEach((item) => {
      const v = Number(draft[item.key]) || 0;
      if (v > 0) out[item.key] = v;
    });
    return out;
  }

  function breakdownComplete(draft, items) {
    return Math.abs(draftSum(draft, items) - (parseAmount(amountInput.value) || 0)) <= 0.01;
  }

  function paintSum(sumEl, draft, items) {
    const amount = parseAmount(amountInput.value) || 0;
    const sum = draftSum(draft, items);
    sumEl.textContent = `Mangler at fordele: ${formatKr(amount - sum)}`;
    sumEl.classList.toggle('budget-negative', Math.abs(sum - amount) > 0.01);
  }

  function renderBreakdown(wrap, prefix, draft, items, sumEl) {
    const rows = el('div', `${prefix}-rows`);
    items.forEach((item) => {
      const row = el('div', `${prefix}-row`);
      row.appendChild(el('span', `${prefix}-label`, item.label));
      const input = el('input');
      input.type = 'text';
      input.inputMode = 'decimal';
      const existing = draft[item.key];
      input.value = existing != null ? String(existing).replace('.', ',') : '';
      input.addEventListener('input', () => {
        draft[item.key] = parseAmount(input.value) || 0;
        paintSum(sumEl, draft, items);
      });
      row.appendChild(input);
      rows.appendChild(row);
    });
    wrap.textContent = '';
    wrap.appendChild(el('h3', `${prefix}-title`, 'Fordeling af beløb'));
    wrap.appendChild(rows);
    wrap.appendChild(sumEl);
    paintSum(sumEl, draft, items);
  }

  function updateCategoryDependents() {
    categoryHint.textContent = categoryChanged()
      ? `Nyt bilagsnummer: ${previewBilag(categorySelect.value)} (i stedet for ${exp.bilag || '-'}).`
        + (exp.receiptFile ? ' Kvitteringen omdøbes.' : '')
      : '';
    categoryHint.hidden = !categoryChanged();

    const streg = needsStregBreakdown();
    stregBreakdownWrap.hidden = !streg;
    if (streg) renderBreakdown(stregBreakdownWrap, 'budget-streg-breakdown', stregBreakdownDraft, stregRows(), stregBreakdownSumEl);

    const subs = currentSubcategories();
    subBreakdownWrap.hidden = subs.length === 0;
    if (subs.length > 0) renderBreakdown(subBreakdownWrap, 'budget-sub-breakdown', subBreakdownDraft, subs, subBreakdownSumEl);
  }

  form.appendChild(stregBreakdownWrap);
  form.appendChild(subBreakdownWrap);
  categorySelect.addEventListener('change', updateCategoryDependents);
  amountInput.addEventListener('input', () => {
    if (needsStregBreakdown()) paintSum(stregBreakdownSumEl, stregBreakdownDraft, stregRows());
    const subs = currentSubcategories();
    if (subs.length > 0) paintSum(subBreakdownSumEl, subBreakdownDraft, subs);
  });
  updateCategoryDependents();

  // Shared by both Gem and Slet — deleting an expense shouldn't be blocked
  // on an incomplete breakdown (that's a "fix the split" concern, not a
  // "can this record be removed" one), so that check lives only in Gem's
  // own click handler below, not here.
  function validate() {
    if (!(parseAmount(amountInput.value) > 0)) return 'Angiv et gyldigt beløb.';
    if (!paidByInput.value.trim()) return 'Angiv udlægsholder.';
    return '';
  }

  // Slet never carries a category change (the payload keeps the expense's
  // own category), so deleting can't renumber its bilag.
  function buildPayload(deleted) {
    return {
      id: exp.id,
      amount: parseAmount(amountInput.value),
      date: String(exp.date || '').slice(0, 10) || todayIso(),
      paidBy: paidByInput.value.trim(),
      settled: true,
      comment: commentInput.value.trim(),
      name: exp.name || '',
      phone: exp.phone || '',
      deleted,
      budgetId: budgetViewId,
    };
  }

  const confirmBtn = budgetPillBtn('Gem', 'site-btn-warm');
  confirmBtn.addEventListener('click', async () => {
    const msg = validate();
    if (msg) { error.textContent = msg; return; }
    const subs = currentSubcategories();
    if (needsStregBreakdown()) {
      if (stregRows().length === 0) { error.textContent = 'Stregregnskabet har ingen drikkevarer at fordele på.'; return; }
      if (!breakdownComplete(stregBreakdownDraft, stregRows())) { error.textContent = 'Fordel hele beløbet på drikkevarer.'; return; }
    }
    if (subs.length > 0 && !breakdownComplete(subBreakdownDraft, subs)) {
      error.textContent = 'Fordel hele beløbet på underkategorier.';
      return;
    }
    confirmBtn.disabled = true;
    error.textContent = '';
    const payload = buildPayload(false);
    if (categoryChanged()) payload.category = categorySelect.value;
    if (needsStregBreakdown()) payload.stregBreakdown = draftFor(stregBreakdownDraft, stregRows());
    if (subs.length > 0) payload.subBreakdown = draftFor(subBreakdownDraft, subs);
    const result = await budgetApi('budget_expense_update', payload);
    if (result.ok) {
      close();
      reloadAdmin(root);
    } else {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
    }
  });

  const deleteBtn = budgetPillBtn('Slet', 'site-btn-danger');
  deleteBtn.addEventListener('click', () => {
    const msg = validate();
    if (msg) { error.textContent = msg; return; }
    openExpenseDeleteConfirm(root, exp, buildPayload(true), close);
  });

  actions.appendChild(deleteBtn);
  actions.appendChild(confirmBtn);
}

// Confirm soft-deleting a paid expense — hides it from the budget totals
// and crosses it out in the table, but keeps the record and receipt so it
// can be restored (or permanently removed) later from the same edit modal.
function openExpenseDeleteConfirm(root, exp, payload, closeParent) {
  const { modal, form, error, actions, close } = siteOpenEditModal('');
  modal.classList.add('site-confirm-modal');
  const heading = modal.querySelector('h2');
  if (heading) heading.remove();

  form.appendChild(el('p', 'site-confirm-text', 'Slet udgiften?'));
  form.appendChild(el('p', 'budget-intro',
    'Kvitteringen bevares, og udgiften kan gendannes.'));

  const cancelBtn = budgetPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);

  const confirmBtn = budgetPillBtn('Slet', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await budgetApi('budget_expense_update', payload);
    if (result.ok) {
      close();
      closeParent();
      reloadAdmin(root);
    } else {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
    }
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// Confirm permanently removing an already soft-deleted expense — this is
// the only path that actually deletes the ledger record and its receipt
// file. No renumbering of other receipts in the category: budget_next_n()
// already picks max-existing-n + 1 specifically so deletions never reuse
// a bilag number, so a gap in the sequence is expected, not a bug.
function openExpenseRemoveConfirm(root, exp, closeParent) {
  const { modal, form, error, actions, close } = siteOpenEditModal('');
  modal.classList.add('site-confirm-modal');
  const heading = modal.querySelector('h2');
  if (heading) heading.remove();

  form.appendChild(el('p', 'site-confirm-text', 'Fjern udgiften permanent?'));
  form.appendChild(el('p', 'budget-intro',
    'Kvitteringen slettes, og dette kan ikke fortrydes.'));

  const cancelBtn = budgetPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);

  const confirmBtn = budgetPillBtn('Fjern', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await budgetApi('budget_expense_remove', { id: exp.id, budgetId: budgetViewId });
    if (result.ok) {
      close();
      closeParent();
      reloadAdmin(root);
    } else {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
    }
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// ── Admin: Stregregnskab (bar tally accounting) ──────────────
// Two areas, deliberately different edit models:
// - The grid (buildStregSheetCard/stregBuildTable) is always editable
//   (mirrors Fællesspisning's own grid look, no read-only view) and
//   auto-saves one row at a time, like Fællesspisning: Navn and each count
//   commit on change (blur), "har betalt" on click, each sending only the
//   changed field via streg_upsert_row (stregCommitRow), so two admins
//   editing different rows/cells never overwrite each other. A new "+"
//   row stays local until its Navn is filled. Column set/order/labels/
//   prices are entirely managed from the Priser card; the grid just
//   follows whatever stregState.categories currently is.
// - The Priser card (buildStregPricesCard) is live-save, no batching at
//   all (mirrors budgetWireDropHighlight/budgetMoveDraftItem's generic
//   drag helpers from buildCategoryEditSection above, but not its
//   Gem-batched draft model) — label/price commit on blur, reorder commits
//   on drop, each resending the whole category list via streg_save_categories
//   immediately, then refreshing the grid card (stregRefreshSheetCard) so
//   its columns/Betaling never go stale. The rebuild keeps the grid's
//   working copy (stregSheetDraft), so a still-unnamed "+" row survives it.

// Page-wide tab bar switching between the ordinary Budget view and
// Stregregnskab — styled like Formularer's own Oversigt/Ny-formular tabs
// (forms.css's .forms-admin-tabs/.forms-admin-tab, duplicated here as
// .budget-mode-tabs/.budget-mode-tab per the site's per-feature-duplication
// convention, since budget.html doesn't load forms.css). Replaces the
// small toggle card that used to sit in the right column.
function renderBudgetModeTabs(container) {
  const tabs = el('div', 'site-tabs');
  const budgetTab = el('button', 'site-tab' + (budgetStregMode ? '' : ' active'), 'Budget');
  budgetTab.type = 'button';
  budgetTab.addEventListener('click', () => { if (budgetStregMode) budgetSwitchMode(false); });
  tabs.appendChild(budgetTab);
  const stregTab = el('button', 'site-tab' + (budgetStregMode ? ' active' : ''), 'Stregregnskab');
  stregTab.type = 'button';
  stregTab.addEventListener('click', () => { if (!budgetStregMode) budgetSwitchMode(true); });
  tabs.appendChild(stregTab);
  container.appendChild(tabs);
}

async function budgetSwitchMode(streg) {
  budgetSetStregMode(streg);
  const root = document.getElementById('budget-root');
  const scrollY = window.scrollY;
  await loadAndRenderAdmin(root, { showLoading: false });
  window.scrollTo(0, scrollY);
}

// The grid's working copy: a deep clone of stregState.rows (counts cloned
// too, so typing never mutates the saved stregState in place), (re)built
// the first time buildStregSheetCard() renders after a fresh load/reset/
// sync. Every change is committed per row right away (stregCommitRow); a
// row only lives here alone while it's a new "+" row without a Navn.
let stregSheetDraft = null;

// Card-level auto-save status ("Gemmer …" / "Gemt" / the last error),
// shared by every row commit. stregSaveStatusEl is re-pointed each time
// the card is rebuilt.
let stregSavesPending = 0;
let stregSaveError = '';
let stregSaveStatusEl = null;
function stregPaintSaveStatus() {
  if (!stregSaveStatusEl) return;
  if (stregSavesPending > 0) {
    stregSaveStatusEl.textContent = 'Gemmer…';
    stregSaveStatusEl.className = 'site-save-status';
  } else if (stregSaveError) {
    stregSaveStatusEl.textContent = stregSaveError;
    stregSaveStatusEl.className = 'site-save-status error';
  } else {
    stregSaveStatusEl.textContent = 'Gemmes automatisk';
    stregSaveStatusEl.className = 'site-save-status';
  }
}

// Set by buildStregPricesCard() to its own local refreshComputed closure —
// lets a grid save/reset (the only two things that change stregState.rows)
// refresh the Priser card's own per-unit preview against the new saved
// tally totals, without either card needing to know the other's internals.
let stregPriceRefreshComputed = null;

// Total tally count recorded for one category across every row of the
// given rows list — the shared denominator behind both
// stregComputePricePerUnit() and the Priser card's own live preview of an
// as-yet-uncommitted price. Defaults to the last-saved
// stregState.rows; the grid's own edit-mode table passes its in-progress
// draft instead, so Betaling recomputes instantly against what's actually
// being typed rather than stale saved counts.
function stregCategoryTallyTotal(key, rows) {
  return (rows || stregState.rows).reduce((sum, r) => sum + (Number((r.counts || {})[key]) || 0), 0);
}

// "Indkøb" per drink-category key — summed across every non-deleted
// Stregnskab-category expense's own stregBreakdown (set at approval time,
// see budget_approve/openRequestEditModal). This is the stregregnskab
// analogue of Budget's own "brugt" column: always derived from real
// expenses, never hand-typed or stored. Recomputed fresh on every call
// rather than cached — cheap given the expected data volume (one revy's
// worth of bar receipts).
function stregComputeIndkobByKey() {
  const map = {};
  budgetState.expenses.forEach((e) => {
    if (e.deleted || e.category !== budgetStregCategoryKey()) return;
    const breakdown = e.stregBreakdown || {};
    Object.keys(breakdown).forEach((k) => {
      map[k] = (map[k] || 0) + (Number(breakdown[k]) || 0);
    });
  });
  return map;
}

// STREGPRIS PR STYK per category — derived Indkøb (see
// stregComputeIndkobByKey) divided by the total tally count recorded for
// that category across every row; null (rendered as "—") while either side
// of that division is zero, so a category with no purchases yet or no
// tallies sold yet never divides by zero.
function stregComputePricePerUnit(rows) {
  const indkob = stregComputeIndkobByKey();
  const perUnit = {};
  stregState.categories.forEach((c) => {
    const price = indkob[c.key] || 0;
    const total = stregCategoryTallyTotal(c.key, rows);
    perUnit[c.key] = (price > 0 && total > 0) ? price / total : null;
  });
  return perUnit;
}

function stregRowBetaling(row, perUnit) {
  const counts = row.counts || {};
  return stregState.categories.reduce((sum, c) => {
    const count = Number(counts[c.key]) || 0;
    const p = perUnit[c.key];
    return sum + (p ? count * p : 0);
  }, 0);
}

// ── Stregregnskab: Mad (Fællesspisning's Egenbetaling) ───────
// An admin sets one total on Fællesspisning (Boss Box → Egenbetaling). It
// is split evenly over every ticked meal in that sheet, so a meal costs
// the same on every day and for every person, and each person owes their
// number of meals times that price. Fællesspisning has one sheet for the
// running revy rather than one per budget, so the Mad column is only
// filled in for the active budget; any other budget shows "-".
//
// Afslut revyen empties Fællesspisning and saves the shares on the budget
// (stregState.mad = {egenbetaling, startDate, people: [{navn, source?, meals}]},
// faelles_archive). A budget that has them always shows those instead.
//
// Which meals are ticked is worked out here exactly as faellesspisning.js
// does it (that file isn't loaded on this page; the copies below follow
// faellesRehearsalColumns/faellesDayDefault/faellesIsDayChecked, keep them
// in sync). Day columns come from calendar-data.js, which budget.html
// loads for this alone. The server has a third copy (faelles_mad_snapshot).
let stregMadDoc = null; // faelles_read's reply, or null (not the active budget, or the read failed)

async function stregMadEnsureLoaded() {
  stregMadDoc = null;
  if (stregState && stregState.mad) return;
  if (budgetActiveId == null || budgetViewId !== budgetActiveId) return;
  const result = await budgetApi('faelles_read', {});
  if (result.ok) stregMadDoc = result.data;
}

// One column per date: {date, ids} (every Kalender/extra day id on it).
function stregMadColumns(doc) {
  const hidden = doc.hiddenDays || [];
  const inRange = (date) => date >= doc.startDate && (!doc.endDate || date <= doc.endDate);
  const override = (typeof siteLoadOverride === 'function') ? siteLoadOverride('calendar') : null;
  const events = override || ((typeof CALENDAR_DATA !== 'undefined' && Array.isArray(CALENDAR_DATA)) ? CALENDAR_DATA : []);
  const days = events
    .filter((ev) => (ev.category === 'ove' || ev.category === 'forestilling') && !hidden.includes(ev.id) && inRange(ev.date))
    .map((ev) => ({ id: ev.id, date: ev.date }))
    .concat((doc.extraDays || []).map((d) => ({ id: d.id, date: d.date })));
  const byDate = new Map();
  days.forEach((d) => {
    if (!byDate.has(d.date)) byDate.set(d.date, []);
    byDate.get(d.date).push(d.id);
  });
  return [...byDate.keys()].sort().map((date) => ({ date, ids: byDate.get(date) }));
}

function stregMadIsChecked(row, col) {
  const overrides = (row.dayOverrides && typeof row.dayOverrides === 'object') ? row.dayOverrides : {};
  for (const id of col.ids) {
    if (Object.prototype.hasOwnProperty.call(overrides, id)) return !!overrides[id];
  }
  if (row.attendanceMode === 'in') return false;
  // A row without createdAt counts as joining today, as on Fællesspisning.
  const joined = row.createdAt ? String(row.createdAt).slice(0, 10)
    : ((typeof todayIso === 'function') ? todayIso() : new Date().toISOString().slice(0, 10));
  return col.date >= joined;
}

function stregMadNormName(navn) {
  return String(navn || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('da');
}

// Each Fællesspisning person's food share, matched to a grid row: first by
// the Formularer response both rows were synced from, else by name. Returns
// {byRow: Map(grid row → kr), unmatched: [{navn, amount}]}, or null when
// there's nothing to show (no Egenbetaling set, or neither the active
// budget nor one with saved shares).
// `rows` is the grid's working copy; a draft row has no `source`, so it's
// looked up on the saved row with the same id.
function stregMadByRow(rows) {
  const saved = stregState.mad;
  const doc = saved || stregMadDoc;
  const total = doc ? Number(doc.egenbetaling) || 0 : 0;
  if (!doc || total <= 0) return null;
  let people = saved ? (saved.people || []) : null;
  if (!people) {
    const columns = stregMadColumns(doc);
    people = (doc.rows || []).map((r) => ({
      navn: (r.answers && r.answers.navn) || '',
      source: r.source,
      meals: columns.reduce((n, col) => n + (stregMadIsChecked(r, col) ? 1 : 0), 0),
    }));
  }
  const totalMeals = people.reduce((n, p) => n + p.meals, 0);
  const byRow = new Map();
  const unmatched = [];
  if (totalMeals === 0) return { byRow, unmatched };
  const perMeal = total / totalMeals;

  const bySource = new Map();
  const byName = new Map();
  rows.forEach((r) => {
    const saved = r.id ? stregState.rows.find((s) => s.id === r.id) : null;
    const src = saved && saved.source;
    if (src && src.formId && src.responseId) bySource.set(`${src.formId}/${src.responseId}`, r);
    const name = stregMadNormName(r.navn);
    if (name && !byName.has(name)) byName.set(name, r);
  });

  people.forEach((p) => {
    if (p.meals === 0) return;
    const amount = p.meals * perMeal;
    const src = p.source;
    const navn = p.navn || '';
    const target = (src && src.formId && src.responseId && bySource.get(`${src.formId}/${src.responseId}`))
      || byName.get(stregMadNormName(navn));
    if (target) byRow.set(target, (byRow.get(target) || 0) + amount);
    else unmatched.push({ navn: navn.trim() || 'Uden navn', amount });
  });
  unmatched.sort((a, b) => a.navn.localeCompare(b.navn, 'da', { sensitivity: 'base' }));
  return { byRow, unmatched };
}

// Structural change (category add/remove/reorder, form connected/
// disconnected) — rebuilds every Stregregnskab card outright.
function stregRefreshCards() {
  const oldSheet = document.querySelector('.streg-sheet-card');
  if (oldSheet) oldSheet.replaceWith(buildStregSheetCard());
  const oldPrices = document.querySelector('.streg-prices-card');
  if (oldPrices) oldPrices.replaceWith(buildStregPricesCard());
  stregRefreshConnectCard();
  budgetSyncPendingColumnHeight();
}

function stregRefreshConnectCard() {
  const old = document.querySelector('.streg-connect-card');
  if (old) old.replaceWith(buildStregConnectCard());
}

// The middle card of the top row: which Formularer form the names come
// from, and the button that opens stregOpenConnectModal. Read-only (boss)
// sees only the status.
function buildStregConnectCard() {
  const card = el('section', 'card streg-connect-card');
  // Button beside the title (top right), so the status line below has the
  // card's full width and a long form title shows whole, wrapping if needed.
  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Forbind til formular'));
  const connection = stregState.connection;
  if (!budgetReadOnly()) {
    const btn = el('button', 'btn-small', connection ? 'Skift forbindelse' : 'Forbind');
    btn.type = 'button';
    btn.addEventListener('click', () => stregOpenConnectModal());
    head.appendChild(btn);
  }
  card.appendChild(head);
  card.appendChild(el('p', 'streg-connect-status' + (connection ? ' streg-connect-status-on' : ''),
    connection ? `Forbundet til: ${connection.formTitle || 'formular'}` : 'Ikke forbundet'));
  return card;
}

// Rebuilds only the grid card — used by its own Rediger/Annuller/Gem/
// Nulstil actions, and by Priser's own live commitAll() (whose column/price
// changes the grid needs to reflect immediately) — either way, leaving the
// other card's own DOM alone means neither ever loses focus/gets torn down
// by the other's edits.
function stregRefreshSheetCard() {
  const oldSheet = document.querySelector('.streg-sheet-card');
  if (oldSheet) oldSheet.replaceWith(buildStregSheetCard());
  budgetSyncPendingColumnHeight();
}

function renderStregSheetCard(container) {
  container.appendChild(buildStregSheetCard());
  ensureBudgetSheetTimers(container);
}

// Always editable (mirrors Fællesspisning's own grid look — no separate
// read-only view/Rediger toggle), auto-saved per row (see stregCommitRow)
// with the save status in the bottom bar. Every derived Betaling
// recomputes instantly (on every keystroke) against the working copy.
// "Nulstil" is a separate, immediately-confirmed destructive action
// (mirrors the main Budget sheet's own "Slet") that clears every row
// outright. Removing a row asks first (stregOpenDeleteGridRowConfirm,
// styled like Fællesspisning's own row-delete confirm) unless it was never
// saved (a still-unnamed "+" row) — nothing to lose there yet.
function buildStregSheetCard() {
  const card = el('section', 'card budget-sheet-card streg-sheet-card');
  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Stregregnskab'));
  card.appendChild(head);

  if (stregState.error) {
    card.appendChild(el('p', 'budget-msg error', stregState.error));
    return card;
  }

  if (!stregSheetDraft) {
    stregSheetDraft = stregState.rows.map((r) => ({ id: r.id, navn: r.navn || '', counts: { ...(r.counts || {}) }, paid: !!r.paid }));
  }
  const draft = stregSheetDraft;
  const wrap = el('div', 'streg-table-wrap');
  const madNote = el('p', 'site-hint streg-mad-note');
  const sheet = stregBuildTable(draft, madNote);
  wrap.appendChild(sheet);
  card.appendChild(wrap);
  card.appendChild(madNote);
  // The header row follows the page down a long sheet.
  siteStickyHead(sheet.tHead);

  const actions = el('div', 'budget-save-bar');

  const resetBtn = el('button', 'site-btn-danger', 'Nulstil');
  resetBtn.type = 'button';
  resetBtn.addEventListener('click', () => stregOpenResetConfirm());
  // Read-only keeps an empty placeholder so Udskriv stays centred.
  actions.appendChild(budgetReadOnly() ? el('span') : resetBtn);

  const printBtn = el('button', 'site-btn-warm budget-center-btn', 'Udskriv');
  printBtn.type = 'button';
  printBtn.addEventListener('click', () => stregOpenPrintSheet(draft));
  actions.appendChild(printBtn);

  const saveGroup = el('div', 'streg-save-group');
  stregSaveStatusEl = el('span', 'site-save-status');
  if (!budgetReadOnly()) saveGroup.appendChild(stregSaveStatusEl);
  actions.appendChild(saveGroup);
  stregPaintSaveStatus();

  card.appendChild(actions);

  return card;
}

// ── Hover tooltip (icon-button labels, truncated Navn cell's full text) ──
// Mirrors faellesspisning.js's own faellesShowFieldTooltip/
// faellesHideFieldTooltip (that file isn't loaded on this page, per the
// per-feature duplication convention documented in CLAUDE.md): a
// fixed-position dark box. Originally streg-only (hence the name budging
// against that convention a little), now also used by the Afventende
// udlæg action icons — a native title attribute's own tooltip renders
// inconsistently (slow, sometimes not at all) across browsers, unlike this
// page-controlled one.
let budgetFieldTooltipEl = null;
function budgetShowFieldTooltip(anchor, text) {
  budgetHideFieldTooltip();
  const tip = el('div', 'budget-field-tooltip', text);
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
  budgetFieldTooltipEl = tip;
}
function budgetHideFieldTooltip() {
  if (budgetFieldTooltipEl) { budgetFieldTooltipEl.remove(); budgetFieldTooltipEl = null; }
}

// Wires the tooltip above onto an icon-only button (aria-label doubles as
// the tooltip text) — used by the Afventende udlæg action icons instead of
// a plain title attribute. Also hidden on click, since the button's own
// click handler opens a modal over it.
function budgetWireIconTooltip(btn, label) {
  btn.setAttribute('aria-label', label);
  btn.addEventListener('mouseenter', () => budgetShowFieldTooltip(btn, label));
  btn.addEventListener('mouseleave', budgetHideFieldTooltip);
  btn.addEventListener('click', budgetHideFieldTooltip);
}

function stregAddPlusBtn(title, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'site-icon-btn site-add-plus';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.textContent = '+';
  btn.addEventListener('click', onClick);
  return btn;
}

// Columns are driven entirely by stregState.categories, in its current
// order — adding/removing/reordering a column happens exclusively in the
// Priser card (buildStregPricesCard), never from the grid itself; this
// table just follows along. `rows` is the working copy (stregSheetDraft).
// After the drink columns come three fixed ones: Drikke (the tallies'
// price), Mad (the row's share of Fællesspisning's Egenbetaling, see
// stregMadByRow) and I alt. `madNote` lists food shares that found no row.
function stregBuildTable(rows, madNote) {
  const betalingCells = new Map(); // draft row object -> {drikke, mad, total} <td>s, scoped to this one render

  function recomputeAll() {
    const perUnit = stregComputePricePerUnit(rows);
    const mad = stregMadByRow(rows);
    betalingCells.forEach((cells, row) => {
      const drikke = stregRowBetaling(row, perUnit);
      const food = mad ? (mad.byRow.get(row) || 0) : 0;
      cells.drikke.textContent = formatKr(drikke);
      cells.mad.textContent = mad ? formatKr(food) : '-';
      cells.total.textContent = formatKr(drikke + food);
    });
    const missing = mad ? mad.unmatched : [];
    madNote.textContent = missing.length
      ? 'Mad for personer fra Fællesspisning uden en række her: '
        + missing.map((m) => `${m.navn} (${formatKr(m.amount)})`).join(', ') + '.'
      : '';
  }

  const table = el('table', 'streg-table site-sheet site-sheet-lines');

  const thead = el('thead');
  const headRow = el('tr');
  headRow.appendChild(el('th', 'streg-col-navn', 'Navn'));
  stregState.categories.forEach((c) => {
    headRow.appendChild(el('th', 'streg-col-count', c.label));
  });
  headRow.appendChild(el('th', 'streg-col-money streg-col-drikke', 'Drikke'));
  headRow.appendChild(el('th', 'streg-col-money', 'Mad'));
  headRow.appendChild(el('th', 'streg-col-money streg-col-betaling', 'I alt'));
  if (!budgetReadOnly()) headRow.appendChild(el('th', '', ''));
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = el('tbody');
  const sortedRows = rows.slice()
    .sort((a, b) => (a.navn || '').localeCompare(b.navn || '', 'da', { sensitivity: 'base' }));
  sortedRows.forEach((row) => tbody.appendChild(
    stregRenderRow(row, betalingCells, recomputeAll, rows)));

  if (budgetReadOnly()) {
    table.appendChild(tbody);
    recomputeAll();
    return table;
  }

  const addRow = el('tr', 'streg-add-row');
  const addCell = el('td', 'streg-add-row-plus-cell');
  addCell.colSpan = 4 + stregState.categories.length;
  addCell.appendChild(stregAddPlusBtn('Tilføj række', () => {
    const draftRow = { id: null, navn: '', counts: {}, paid: false };
    rows.push(draftRow);
    const tr = stregRenderRow(draftRow, betalingCells, recomputeAll, rows);
    tbody.insertBefore(tr, addRow);
    recomputeAll();
    const firstInput = tr.querySelector('input[type="text"]');
    if (firstInput) firstInput.focus();
  }));
  addRow.appendChild(addCell);
  addRow.appendChild(el('td')); // filler under the trailing per-row remove column
  tbody.appendChild(addRow);

  table.appendChild(tbody);
  recomputeAll();
  return table;
}

function stregRenderRow(row, betalingCells, recomputeAll, rows) {
  const tr = el('tr');

  const navnTd = el('td', 'streg-col-navn');
  // Checkbox+input sit in their own inner flex row rather than making the
  // <td> itself display:flex — that knocked the cell out of normal
  // table-cell layout, breaking its row's own border-bottom (its height no
  // longer matched its siblings', reading as a "break in the line").
  const navnWrap = el('div', 'streg-navn-wrap');
  navnTd.appendChild(navnWrap);

  // Marks a row as paid — saved like any other field; only reset by
  // Nulstil (a full clear) or a Formularer sync recreating the row.
  // Toggles the Drikke/Mad/I alt cells' strike-through below.
  const paidCheckbox = document.createElement('input');
  paidCheckbox.type = 'checkbox';
  paidCheckbox.className = 'streg-paid-checkbox';
  paidCheckbox.checked = !!row.paid;
  paidCheckbox.title = 'Har betalt';
  paidCheckbox.disabled = budgetReadOnly();
  paidCheckbox.addEventListener('change', () => {
    row.paid = paidCheckbox.checked;
    moneyTds.forEach((td) => td.classList.toggle('streg-paid', row.paid));
    stregCommitRow(row, { paid: row.paid });
  });
  navnWrap.appendChild(paidCheckbox);

  const navnInput = document.createElement('input');
  navnInput.type = 'text';
  navnInput.className = 'site-inline-field';
  navnInput.value = row.navn || '';
  navnInput.placeholder = 'Påkrævet';
  navnInput.addEventListener('input', () => {
    row.navn = navnInput.value;
    // Mad is matched to a row by name, so a rename can move it.
    recomputeAll();
  });
  // Commits on change (= blur after an edit). The server refuses an empty
  // Navn, so clearing a saved row's name puts the saved one back; a new
  // row simply waits until it has one.
  navnInput.addEventListener('change', () => {
    const navn = navnInput.value.trim();
    if (!navn) {
      if (row.id) {
        const saved = stregState.rows.find((r) => r.id === row.id);
        row.navn = saved ? saved.navn : row.navn;
        navnInput.value = row.navn;
        siteShowToast('Navn kan ikke være tomt.');
      }
      return;
    }
    row.navn = navn;
    navnInput.value = navn;
    stregCommitRow(row, { navn });
  });
  // A name too long for the column is truncated with an ellipsis (CSS) —
  // show the full text in a hover tooltip, mirroring faellesspisning.js's
  // own faellesShowFieldTooltip for its truncated Madforbehold field (not
  // loaded on this page, per the site's per-feature duplication
  // convention). Re-checked on every keystroke, not just once, since
  // typing can push a name past the truncation point.
  navnInput.addEventListener('mouseenter', () => {
    if (navnInput.scrollWidth > navnInput.clientWidth && navnInput.value) {
      budgetShowFieldTooltip(navnInput, navnInput.value);
    }
  });
  navnInput.addEventListener('mouseleave', budgetHideFieldTooltip);
  navnInput.addEventListener('focus', budgetHideFieldTooltip);
  budgetMarkReadOnly(navnInput);
  navnWrap.appendChild(navnInput);
  tr.appendChild(navnTd);

  stregState.categories.forEach((c) => {
    const td = el('td', 'streg-col-count');
    const val = (row.counts || {})[c.key];
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'site-inline-field';
    input.min = '0';
    input.step = '1';
    input.inputMode = 'numeric';
    input.value = val ? String(val) : '';
    // Recomputes on every keystroke (instant Drikke/I alt feedback)
    // without reformatting the field's own live value — only 'blur'
    // normalizes what's displayed, so typing "10" doesn't get clobbered
    // mid-entry by a premature round-trip through Math.round.
    input.addEventListener('input', () => {
      const n = Math.max(0, Math.round(Number(input.value) || 0));
      if (!row.counts) row.counts = {};
      if (n) row.counts[c.key] = n;
      else delete row.counts[c.key];
      recomputeAll();
    });
    input.addEventListener('change', () => {
      stregCommitRow(row, { counts: { [c.key]: (row.counts || {})[c.key] || 0 } });
    });
    input.addEventListener('blur', () => {
      const n = (row.counts || {})[c.key] || 0;
      input.value = n ? String(n) : '';
    });
    budgetMarkReadOnly(input);
    td.appendChild(input);
    tr.appendChild(td);
  });

  const drikkeTd = el('td', 'streg-col-money streg-col-drikke');
  const madTd = el('td', 'streg-col-money');
  const betalingTd = el('td', 'streg-col-money streg-col-betaling');
  const moneyTds = [drikkeTd, madTd, betalingTd];
  moneyTds.forEach((td) => {
    if (row.paid) td.classList.add('streg-paid');
    tr.appendChild(td);
  });
  betalingCells.set(row, { drikke: drikkeTd, mad: madTd, total: betalingTd });
  if (budgetReadOnly()) return tr;

  const removeTd = el('td');
  const removeBtn = el('button', 'site-icon-btn site-icon-btn-danger streg-remove-btn', '✕');
  removeBtn.type = 'button';
  removeBtn.title = 'Fjern række';
  removeBtn.addEventListener('click', () => {
    const doRemove = () => {
      row._deleted = true;
      const idx = rows.indexOf(row);
      if (idx !== -1) rows.splice(idx, 1);
      betalingCells.delete(row);
      tr.remove();
      recomputeAll();
    };
    // Never saved (and not being created right now) — nothing to lose, so
    // no confirm needed.
    if (row.id === null && !row._inFlight) doRemove();
    else stregOpenDeleteGridRowConfirm(row, doRemove);
  });
  removeTd.appendChild(removeBtn);
  tr.appendChild(removeTd);

  return tr;
}

// Styled "Er du sikker?" overlay, mirrors Fællesspisning's own row-delete
// confirm. Deletes on the server right away (streg_delete_row), after any
// in-flight commit of the row has landed (so a just-created row has its id).
function stregOpenDeleteGridRowConfirm(row, onConfirm) {
  const { modal, form, error, actions, close } = siteOpenEditModal('');
  modal.classList.add('site-confirm-modal', 'streg-confirm-modal');
  const heading = modal.querySelector('h2');
  if (heading) heading.remove();

  form.appendChild(el('p', 'site-confirm-text',
    row.navn ? `Fjern "${row.navn}"?` : 'Fjern denne række?'));
  form.appendChild(el('p', 'budget-intro', 'Dette kan ikke fortrydes.'));

  const cancelBtn = budgetPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);
  const confirmBtn = budgetPillBtn('Fjern', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    if (row._inFlight) await row._inFlight;
    if (row.id) {
      const result = await budgetApi('streg_delete_row', { budgetId: budgetViewId, rowId: row.id });
      if (!result.ok) {
        confirmBtn.disabled = false;
        if (result.message) error.textContent = result.message;
        return;
      }
      stregState.rows = stregState.rows.filter((r) => r.id !== row.id);
      if (stregPriceRefreshComputed) stregPriceRefreshComputed();
    }
    close();
    onConfirm();
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// Auto-save of one grid row (streg_upsert_row). `patch` holds only the
// field(s) just changed — `navn`, `paid`, or `counts: {key: n}` (0 clears
// it) — so concurrent edits to other cells survive. A row without an id is
// created with everything it has once its Navn is filled; until then a
// commit is a no-op (the Navn commit creates it). Commits on the same row
// are chained on row._inFlight, so a create always lands before the edits
// queued behind it (no duplicate rows) and those then patch by id.
function stregCommitRow(row, patch) {
  const budgetId = budgetViewId;
  const run = (row._inFlight || Promise.resolve()).then(async () => {
    if (row._deleted) return;
    let body;
    if (row.id) {
      body = { rowId: row.id, ...patch };
    } else {
      const navn = (row.navn || '').trim();
      if (!navn) return;
      body = { navn, counts: { ...(row.counts || {}) }, paid: !!row.paid };
    }
    stregSavesPending++;
    stregPaintSaveStatus();
    const result = await budgetApi('streg_upsert_row', { budgetId, ...body });
    stregSavesPending--;
    if (!result.ok) {
      // A cancelled password prompt (message '') still leaves the edit
      // unsaved, so say so rather than staying silent.
      stregSaveError = result.message || 'Ikke gemt.';
      stregPaintSaveStatus();
      return;
    }
    stregSaveError = '';
    stregPaintSaveStatus();
    const saved = result.data.row;
    row.id = saved.id;
    const idx = stregState.rows.findIndex((r) => r.id === saved.id);
    if (idx === -1) stregState.rows.push(saved);
    else stregState.rows[idx] = saved;
    if (stregPriceRefreshComputed) stregPriceRefreshComputed();
  });
  row._inFlight = run;
  run.then(() => { if (row._inFlight === run) row._inFlight = null; });
  return run;
}

// Immediate destructive action (its own "Er du sikker?" confirm, mirrors
// the main Budget sheet's own "Slet") — clears every row in this budget's
// stregregnskab in one call.
function stregOpenResetConfirm() {
  const { modal, form, error, actions, close } = siteOpenEditModal('');
  modal.classList.add('site-confirm-modal', 'streg-confirm-modal');
  const heading = modal.querySelector('h2');
  if (heading) heading.remove();

  form.appendChild(el('p', 'site-confirm-text', 'Nulstil stregregnskabet?'));
  let text = 'Dette kan ikke fortrydes.';
  form.appendChild(el('p', 'budget-intro', text));

  const cancelBtn = budgetPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);
  const confirmBtn = budgetPillBtn('Nulstil', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    // Disconnect first: a still-connected form would otherwise re-sync
    // every past response's name straight back in on its next submission,
    // silently undoing the reset.
    if (stregState.connection) {
      const disconnectResult = await budgetApi('streg_save_connection', { formId: null, budgetId: budgetViewId });
      if (!disconnectResult.ok) {
        confirmBtn.disabled = false;
        if (disconnectResult.message) error.textContent = disconnectResult.message;
        return;
      }
      stregState.connection = null;
    }
    const result = await budgetApi('streg_save_rows', { budgetId: budgetViewId, rows: [] });
    if (!result.ok) {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
      return;
    }
    stregState.rows = result.data.rows || [];
    stregSheetDraft = null;
    close();
    stregRefreshSheetCard();
    stregRefreshConnectCard();
    if (stregPriceRefreshComputed) stregPriceRefreshComputed();
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// "Udskriv" — a plain black/white printable version of the grid, to hand to
// revyster: whatever's on screen right now (the current draft, unsaved
// edits included — same posture as printing straight from the visible
// page), same convention as manus.js's own "Hent stemmeark" print sheet —
// a hidden #budget-print-sheet filled in just before window.print(), shown
// in place of the whole page via css/budget.css's own @media print block.
// A row checked off as paid (stregRenderRow's own checkbox, purely visual,
// never saved — see its own comment) prints with the same strike-through
// Drikke/Mad/I alt it shows on screen.
function stregOpenPrintSheet(draft) {
  const sheet = document.getElementById('budget-print-sheet');
  sheet.textContent = '';

  const title = document.createElement('h2');
  title.className = 'budget-print-title';
  title.textContent = 'Stregregnskab';
  sheet.appendChild(title);

  const perUnit = stregComputePricePerUnit(draft);
  const mad = stregMadByRow(draft);
  const table = document.createElement('table');
  table.className = 'budget-print-table';

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  ['Navn', ...stregState.categories.map((c) => c.label), 'Drikke', 'Mad', 'I alt'].forEach((label) => {
    const th = document.createElement('th');
    th.textContent = label;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  draft
    .filter((r) => (r.navn || '').trim() !== '') // an abandoned "+" row leaves nothing behind, same as Gem
    .slice()
    .sort((a, b) => (a.navn || '').localeCompare(b.navn || '', 'da', { sensitivity: 'base' }))
    .forEach((row) => {
      const tr = document.createElement('tr');
      const tdName = document.createElement('td');
      tdName.textContent = row.navn;
      tr.appendChild(tdName);
      stregState.categories.forEach((c) => {
        const td = document.createElement('td');
        const n = (row.counts || {})[c.key];
        td.textContent = n ? String(n) : '';
        tr.appendChild(td);
      });
      const drikke = stregRowBetaling(row, perUnit);
      const food = mad ? (mad.byRow.get(row) || 0) : 0;
      [formatKr(drikke), mad ? formatKr(food) : '-', formatKr(drikke + food)].forEach((text) => {
        const td = document.createElement('td');
        td.textContent = text;
        if (row.paid) td.className = 'budget-print-paid';
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  table.appendChild(tbody);
  sheet.appendChild(table);

  window.print();
}

// ── Boss: connect the names list to a Formularer form ────────
// Mirrors faellesOpenConnectModal almost exactly, but with only a single
// Navn-field mapping — tally counts have no form-field equivalent, they're
// always typed in directly at the bar. Reuses Forms' own boss-level
// actions (forms_admin_list/forms_admin_read) via budgetApi the same way
// faellesApi does — the shared password/level model doesn't care which
// page a request came from.
// A form's own Revy year, falling back to `fallbackYear` for a form saved
// before productionYear existed — mirrors faellesspisning.js's own
// faellesFormYear.
function stregFormYear(f, fallbackYear) {
  return f.productionYear != null ? f.productionYear : fallbackYear;
}

async function stregOpenConnectModal() {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Forbind til formular');
  modal.classList.add('streg-connect-modal');

  // The connected form's title, right under the modal's title (the top
  // row's card shows it too).
  const currentConnection = stregState.connection;
  if (currentConnection) {
    form.appendChild(el('p', 'streg-connect-current',
      `Forbundet til: ${currentConnection.formTitle || 'formular'}`));
  }

  const status = el('p', 'budget-intro', 'Indlæser formularer…');
  form.appendChild(status);

  const listResult = await budgetApi('forms_admin_list', {});
  status.remove();
  if (!listResult.ok) {
    error.textContent = listResult.message || 'Kunne ikke hente formularer.';
    return;
  }
  const forms = listResult.data.forms || [];
  if (forms.length === 0) {
    form.appendChild(el('p', 'budget-intro', 'Ingen formularer fundet.'));
    return;
  }

  // Defaults to the currently *viewed* budget's own year (not necessarily
  // the current production year — Stregregnskab's toolbar can be viewing
  // any past budget), same "which one am I looking at" convention as the
  // rest of this page. Falls back to this calendar year if that budget's
  // entry isn't found for some reason (shouldn't happen once loaded).
  const viewedEntry = budgetYearsList.find((y) => y.budgetId === budgetViewId);
  const viewedYear = viewedEntry ? viewedEntry.year : new Date().getFullYear();
  const connectedForm = currentConnection ? forms.find((f) => f.id === currentConnection.formId) : null;
  // Revy filter defaults to the viewed budget's year — unless a form is
  // already connected, in which case it defaults to *that* form's own Revy
  // year instead, so the connected form is always the one shown selected
  // when the modal opens (even if it belongs to a different Revy).
  const initialYear = connectedForm ? stregFormYear(connectedForm, viewedYear) : viewedYear;
  const years = Array.from(new Set([
    viewedYear,
    ...(connectedForm ? [stregFormYear(connectedForm, viewedYear)] : []),
    ...forms.map((f) => stregFormYear(f, viewedYear)),
  ])).sort((a, b) => b - a);
  const yearOptions = years.map((y) => ({ value: String(y), label: String(y) }));

  const formOptions = [];
  function formsForYear(year) {
    return forms.filter((f) => stregFormYear(f, viewedYear) === year);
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

  async function loadFormFields(formId) {
    currentFormId = formId;
    navnPicker = null;
    fieldsContainer.replaceChildren();
    if (!formId) {
      fieldsContainer.appendChild(el('p', 'budget-intro', 'Ingen formularer for denne revy.'));
      return;
    }
    fieldsContainer.appendChild(el('p', 'budget-intro', 'Indlæser felter…'));
    const readResult = await budgetApi('forms_admin_read', { formId });
    fieldsContainer.replaceChildren();
    if (!readResult.ok) {
      error.textContent = readResult.message || 'Kunne ikke hente formularen.';
      return;
    }
    const fieldOpts = stregFormFieldOptions(readResult.data.definition);
    if (fieldOpts.length === 0) {
      fieldsContainer.appendChild(el('p', 'budget-intro', 'Formularen har ingen felter at vælge imellem.'));
      return;
    }
    const sameAsConnected = currentConnection && currentConnection.formId === formId;
    const initialNavn = (sameAsConnected && fieldOpts.some((o) => o.value === currentConnection.navnFieldId))
      ? currentConnection.navnFieldId : fieldOpts[0].value;
    navnPicker = siteCreateDropdownField(fieldOpts, initialNavn);
    fieldsContainer.appendChild(siteEditField('Navn-felt', navnPicker));
    fieldsContainer.appendChild(el('p', 'budget-intro',
      'Alle nuværende og fremtidige svar bliver automatisk tilføjet til arket.'));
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
    const disconnectBtn = budgetPillBtn('Fjern', 'site-btn-danger');
    disconnectBtn.addEventListener('click', () => stregOpenDisconnectConfirm(close));
    actions.appendChild(disconnectBtn);
  }

  const connectBtn = budgetPillBtn('Forbind', 'site-btn-success');
  connectBtn.addEventListener('click', async () => {
    if (!currentFormId || !navnPicker) return;
    const formTitle = (forms.find((f) => f.id === currentFormId) || {}).title || '';
    connectBtn.disabled = true;
    error.textContent = '';
    const result = await budgetApi('streg_save_connection', {
      formId: currentFormId,
      navnFieldId: navnPicker.value,
      formTitle,
      budgetId: budgetViewId,
    });
    connectBtn.disabled = false;
    if (!result.ok) {
      error.textContent = result.message || 'Kunne ikke forbinde.';
      return;
    }
    stregState.connection = result.data.connection;
    stregState.rows = result.data.rows;
    stregSheetDraft = null; // discard the (unchanged, since Forbind only enables when clean) draft so the grid rebuilds from the freshly-synced rows
    close();
    stregRefreshCards();
  });
  actions.appendChild(connectBtn);
}

// A form's fields can live either directly on the definition or inside its
// sections — mirrors faellesFormFieldOptions.
function stregFormFieldOptions(definition) {
  const fields = (definition.fields || []).concat(
    (definition.sections || []).flatMap((s) => s.fields || [])
  );
  return fields
    .filter((f) => f && f.id && f.label)
    .map((f) => ({ value: f.id, label: f.label }));
}

function stregOpenDisconnectConfirm(closeParent) {
  const { modal, form, error, actions, close } = siteOpenEditModal('');
  modal.classList.add('site-confirm-modal', 'streg-confirm-modal');
  const heading = modal.querySelector('h2');
  if (heading) heading.remove();

  form.appendChild(el('p', 'site-confirm-text', 'Fjern forbindelsen til formularen?'));
  form.appendChild(el('p', 'budget-intro', 'Rækker der er hentet ind, bliver ikke slettet.'));

  const cancelBtn = budgetPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);
  const confirmBtn = budgetPillBtn('Fjern', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await budgetApi('streg_save_connection', { formId: null, budgetId: budgetViewId });
    if (!result.ok) {
      confirmBtn.disabled = false;
      error.textContent = result.message || 'Kunne ikke fjerne forbindelsen.';
      return;
    }
    stregState.connection = null;
    stregState.rows = result.data.rows;
    stregSheetDraft = null;
    close();
    closeParent();
    stregRefreshCards();
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

function renderStregPricesCard(container) {
  container.appendChild(buildStregPricesCard());
}

// Priser shares the top row with the year toolbar and starts collapsed on
// every page load (kept in memory, so a rebuild doesn't fold it again).
// Collapsed it shows only its title and I alt, as tall as the toolbar.
let stregPricesOpen = false;

// Sits beside the year toolbar in streg mode, where Afventende udlæg is in
// Budget mode. This is where the whole category list is managed (add/rename/reorder/remove + price). Live-save,
// same posture as Fællesspisning's own grid: label/price commit on blur,
// reordering commits on drop, no separate Gem/Gemt status here at all — a
// commit resends the *whole* ordered list in one atomic streg_save_categories
// call regardless of which single field changed (mirrors
// budget_categories_save's own shape), then refreshes the grid card
// (stregRefreshSheetCard) so its columns/Betaling stay in sync with the
// change immediately. This was unsafe back when the grid itself also
// live-saved every tally keystroke (see the git history) — now that the
// grid is its own Rediger/Gem-batched draft, nothing here can race it, so
// there's no reason to make the admin remember to click a second Gem.
// Removing a category asks first (stregOpenDeleteCategoryConfirm, styled
// like the grid's own Nulstil confirm) since it's otherwise irreversible
// with no undo. A brand-new local row (key:null) is never sent until its
// Navn is actually filled in and blurred — an abandoned "+" click leaves
// nothing behind, same posture as the grid's own abandoned-row handling.
// Deliberately no .budget-scroll-wrap here (unlike Afventende udlæg): the
// category list is small and bounded (a handful of drink types), so it
// just sizes to its own content. The heading collapses everything but I alt
// (stregPricesOpen).
function buildStregPricesCard() {
  const card = el('section', 'card streg-prices-card');
  const body = el('div', 'site-collapse-body streg-prices-body');
  const { heading } = siteCollapseHeading('h2', 'Priser', {
    open: stregPricesOpen,
    body,
    onToggle: (open) => {
      stregPricesOpen = open;
      card.classList.toggle('streg-prices-collapsed', !open);
    },
  });
  card.classList.toggle('streg-prices-collapsed', !stregPricesOpen);
  card.appendChild(heading);

  // Local to this card — nothing outside needs these directly; a grid
  // save/reset reaches this card only via stregPriceRefreshComputed below.
  let stregPriceUnitCells = new Map();
  let stregPriceTotalEl = null;

  if (stregState.error) {
    stregPriceRefreshComputed = null;
    card.classList.remove('streg-prices-collapsed');
    card.appendChild(el('p', 'budget-msg error', stregState.error));
    return card;
  }
  card.appendChild(body);

  // price is a derived snapshot (see stregComputeIndkobByKey), not editable
  // — it's recomputed fresh on every full admin reload, same as every other
  // derived value on this page (Pr. streg, Betaling, Brugt, ...).
  const indkob = stregComputeIndkobByKey();
  const items = stregState.categories.map((c) => ({
    key: c.key, label: c.label, price: indkob[c.key] || 0,
  }));

  const errorEl = el('div', 'streg-error');
  body.appendChild(errorEl);

  const header = el('div', 'streg-price-row streg-price-header');
  header.appendChild(el('span', 'streg-price-label-input'));
  header.appendChild(el('span', 'streg-price-col-buy', 'Indkøb'));
  header.appendChild(el('span', 'streg-price-per-unit', 'Pr. streg'));
  header.appendChild(el('span', 'streg-price-header-spacer')); // matches each row's own trailing remove-button column
  body.appendChild(header);

  const list = el('div', 'streg-price-list');
  body.appendChild(list);

  let dragItem = null;

  function refreshComputed() {
    let total = 0;
    items.forEach((item) => {
      total += item.price;
      const tallyTotal = stregCategoryTallyTotal(item.key);
      const perUnitVal = (item.price > 0 && tallyTotal > 0) ? item.price / tallyTotal : null;
      const span = stregPriceUnitCells.get(item);
      if (span) span.textContent = perUnitVal != null ? formatKr(perUnitVal) : '-';
    });
    if (stregPriceTotalEl) stregPriceTotalEl.textContent = formatKr(total);
  }
  stregPriceRefreshComputed = refreshComputed;

  // Resends the whole current items list (minus any still-blank brand-new
  // row — see this section's own header comment). On success, re-syncs
  // each sent item's key/label from the server's own cleaned-up response (a
  // brand-new item's real key in particular) and refreshes the grid card,
  // whose columns/Betaling may now be stale. price is never sent — it's
  // derived, not stored (see stregComputeIndkobByKey).
  async function commitAll() {
    const ready = items.filter((d) => !(d.key === null && d.label.trim() === ''));
    if (ready.length === 0) {
      errorEl.textContent = 'Der skal være mindst én kategori.';
      return { ok: false };
    }
    if (ready.some((d) => !d.label.trim())) {
      errorEl.textContent = 'Udfyld navn for hver kategori.';
      return { ok: false };
    }
    const result = await budgetApi('streg_save_categories', {
      budgetId: budgetViewId,
      categories: ready.map((d) => ({ key: d.key || undefined, label: d.label.trim() })),
    });
    if (!result.ok) {
      errorEl.textContent = result.message || 'Kunne ikke gemme.';
      return result;
    }
    errorEl.textContent = '';
    (result.data.categories || []).forEach((c, i) => {
      if (!ready[i]) return;
      ready[i].key = c.key;
      ready[i].label = c.label;
    });
    stregState.categories = result.data.categories || [];
    refreshComputed();
    stregRefreshSheetCard();
    return { ok: true };
  }

  function renderList() {
    list.textContent = '';
    stregPriceUnitCells = new Map();
    items.forEach((item) => {
      const row = el('div', 'streg-price-row');
      if (budgetReadOnly()) {
        row.appendChild(el('span', 'streg-price-label-input streg-price-label-static', item.label));
        row.appendChild(el('span', 'streg-price-buy-value', formatKr(item.price)));
        const roPerUnit = el('span', 'streg-price-per-unit', '-');
        stregPriceUnitCells.set(item, roPerUnit);
        row.appendChild(roPerUnit);
        row.appendChild(el('span', 'streg-price-header-spacer'));
        list.appendChild(row);
        return;
      }
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        dragItem = item;
        e.dataTransfer.effectAllowed = 'move';
        const ghost = budgetGetDragImageEl();
        ghost.textContent = item.label;
        e.dataTransfer.setDragImage(ghost, 12, 16);
      });
      row.addEventListener('dragend', () => row.classList.remove('budget-drop-target'));
      budgetWireDropHighlight(row, () => {
        if (dragItem && dragItem !== item) {
          budgetMoveDraftItem(items, dragItem, item, renderList);
          commitAll();
        }
      });

      const labelInput = el('input', 'site-inline-field budget-manage-text-input streg-price-label-input');
      labelInput.type = 'text';
      labelInput.value = item.label;
      labelInput.placeholder = 'Navn';
      labelInput.addEventListener('blur', () => {
        if (labelInput.value === item.label) return;
        item.label = labelInput.value;
        commitAll();
      });
      row.appendChild(labelInput);

      // Read-only, same treatment as the "Pr. streg" span next to it —
      // Indkøb is derived from approved Stregnskab expenses' own drink-type
      // breakdown (stregComputeIndkobByKey), never hand-typed here.
      const buySpan = el('span', 'streg-price-buy-value', formatKr(item.price));
      row.appendChild(buySpan);

      const perUnitSpan = el('span', 'streg-price-per-unit', '-');
      stregPriceUnitCells.set(item, perUnitSpan);
      row.appendChild(perUnitSpan);

      const removeBtn = el('button', 'site-icon-btn site-icon-btn-danger budget-manage-remove-btn', '✕');
      removeBtn.type = 'button';
      removeBtn.title = 'Fjern kategori';
      removeBtn.addEventListener('click', () => {
        if (item.key === null) {
          // Never actually saved — just drop it locally, no confirm needed.
          const idx = items.indexOf(item);
          if (idx !== -1) items.splice(idx, 1);
          renderList();
          return;
        }
        if (items.length <= 1) {
          errorEl.textContent = 'Der skal være mindst én kategori.';
          return;
        }
        stregOpenDeleteCategoryConfirm(item, async () => {
          const idx = items.indexOf(item);
          if (idx !== -1) items.splice(idx, 1);
          const result = await commitAll();
          if (result.ok) renderList();
          else if (idx !== -1) items.splice(idx, 0, item); // roll back on failure
          return result;
        });
      });
      row.appendChild(removeBtn);

      list.appendChild(row);
    });

    // A per-row-only drop target can only ever insert *before* that row —
    // this trailing spacer is the only way to drop a drink type after the
    // last one, same drop-tail recipe as wiki.js's/manus.js's own
    // reorderable lists.
    if (budgetReadOnly()) {
      refreshComputed();
      return;
    }
    const tailRow = el('div', 'streg-price-drop-tail');
    budgetWireDropHighlight(tailRow, () => {
      if (dragItem) {
        budgetMoveDraftItem(items, dragItem, null, renderList);
        commitAll();
      }
    });
    list.appendChild(tailRow);

    refreshComputed();
  }
  renderList();

  const addBtn = el('button', 'site-icon-btn site-add-plus site-add-center', '+');
  addBtn.type = 'button';
  addBtn.title = 'Tilføj kategori';
  addBtn.addEventListener('click', () => {
    items.push({ key: null, label: '', price: 0 });
    renderList();
    const lastLabel = list.lastElementChild && list.lastElementChild.querySelector('.streg-price-label-input');
    if (lastLabel) lastLabel.focus();
  });
  if (!budgetReadOnly()) body.appendChild(addBtn);

  const totalRow = el('div', 'streg-price-total');
  totalRow.appendChild(el('span', null, 'I alt'));
  const totalValueEl = el('span');
  stregPriceTotalEl = totalValueEl;
  totalRow.appendChild(totalValueEl);
  card.appendChild(totalRow);
  refreshComputed();

  return card;
}

// Styled "Er du sikker?" overlay, mirrors stregOpenResetConfirm — removing
// a category is otherwise irreversible with no undo (unlike every other
// field here, which just resends the whole list on the next edit).
// `onConfirm` performs the actual removal + commitAll() and returns the
// commit's own {ok, message} result, so a failure (e.g. network) keeps the
// modal open with an inline error instead of silently losing the action.
function stregOpenDeleteCategoryConfirm(item, onConfirm) {
  const { modal, form, error, actions, close } = siteOpenEditModal('');
  modal.classList.add('site-confirm-modal', 'streg-confirm-modal');
  const heading = modal.querySelector('h2');
  if (heading) heading.remove();

  form.appendChild(el('p', 'site-confirm-text',
    item.label ? `Fjern "${item.label}"?` : 'Fjern denne kategori?'));
  form.appendChild(el('p', 'budget-intro', 'Dette kan ikke fortrydes.'));

  const cancelBtn = budgetPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);
  const confirmBtn = budgetPillBtn('Fjern', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    error.textContent = '';
    const result = await onConfirm();
    if (!result.ok) {
      confirmBtn.disabled = false;
      if (result.message) error.textContent = result.message;
      return;
    }
    close();
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// ── Init ─────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('budget-root');
  if (!root) return;
  // The page gate (site.js) already hides <main> for public visitors.
  if (typeof siteHasLevel === 'function' && siteHasLevel('boss')) {
    // Boss gets the same view, read-only (budgetReadOnly).
    loadAndRenderAdmin(root);
  } else if (typeof siteHasLevel === 'function' && siteHasLevel('satyr')) {
    renderRevystForm(root);
  }
});
