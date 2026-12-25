/* =========================================================
   Matematikrevyen – Koordinator (koordinator.html)

   Admin-only cross-cutting tools. First tool: closing out the current
   production year in Manus and starting the next one — see "Afslut
   revyen" below. Øveplan (schedule.js)
   has no server-side state of its own to touch (it's purely
   localStorage-based, per schedule.js's own architecture notes), so
   nothing here needs to reach it directly; it just picks up the reset
   data the next time someone opens it fresh.

   This page deliberately does NOT load js/manus.js (it's wired to
   manus.html's own DOM and would throw here) or js/scenes-data.js/
   js/manuscripts-data.js (the reset payloads below don't need to read
   current scenes/cast/manuscripts content — see koordCloseYear). The
   small PDF-freshness-poll helpers are therefore duplicated from
   manus.js rather than cross-file-reused, same rationale as every
   other page-scoped duplication in this codebase (import.js/
   schedule.js/manus.js's own triple-duplicated role-classification
   logic, scripts/generate-pdfs.js's own copy, etc).

   Second tool: an "Arkiv" section for managing data/archive.json's
   years directly from here (archive.js's own openYearEditor()/
   deleteYear() exist but were never wired to any UI on arkiv.html).
   This page also does NOT load js/archive.js (same reasoning as
   above — it's wired to arkiv.html's own #arkiv-list DOM), so the
   handful of plain, DOM-independent helpers it needs (slug/path
   building, file-to-base64, cover re-encoding) are duplicated here
   too rather than cross-file-reused.

   Third tool: "Masterplan" — a checklist grid (data/masterplan.json)
   replacing an externally-maintained spreadsheet of recurring
   production to-dos, grouped into 5 fixed phase-tabs. See the
   "Masterplan" section below.

   Rendering rule (as elsewhere): createElement/textContent only,
   never innerHTML.
   ========================================================= */

'use strict';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// ── Archive data (with a localStorage-backed shadow after a save) ──
let koordArchiveOverride = siteLoadOverride('archive');

function getEffectiveArchiveYears() {
  return koordArchiveOverride || ARCHIVE_DATA;
}

const ARCHIVE_MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // mirrors archive.js's own constant

// ── Archive year name -> folder/path helpers (duplicated verbatim from
// archive.js — see file header) ────────────────────────────────
function slugifyFolderName(name) {
  const map = { æ: 'ae', ø: 'oe', å: 'aa', Æ: 'Ae', Ø: 'Oe', Å: 'Aa' };
  let s = name.trim().replace(/[æøåÆØÅ]/g, (ch) => map[ch]);
  s = s.replace(/\s+/g, '_').replace(/[^A-Za-z0-9_-]/g, '');
  s = s.replace(/^[_-]+|[_-]+$/g, '');
  return s;
}

function buildArchivePath(folder, kind) {
  if (kind === 'cover') return `archive/${folder}/cover.jpg`;
  return `archive/${folder}/manus.pdf`; // kind === 'manus'
}

function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result); // "data:<mime>;base64,<data>"
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function stripDataUrlPrefix(dataUrl) {
  const i = dataUrl.indexOf(',');
  return i === -1 ? dataUrl : dataUrl.slice(i + 1);
}

// Cover photos are always re-encoded to JPEG so the stored filename/extension
// never changes across re-uploads (overwrite-in-place, no orphan-cleanup
// needed for a changed extension).
async function compressCoverImage(file, { maxWidth = 1600, quality = 0.8 } = {}) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxWidth / bitmap.width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

// Full-array-replace save, mirroring archive.js's own saveYears() — keeps the
// localStorage-backed override shadow (siteLoadOverride/siteSaveOverride) in
// sync so this tab reflects the change immediately, before the worker
// regenerates archive-data.js.
async function saveArchiveYears(next) {
  const result = await siteSaveResource('archive', { years: next });
  if (result.ok) {
    koordArchiveOverride = next;
    siteSaveOverride('archive', next);
    renderArkivSection();
  }
  return result;
}

// ── PDF freshness check (mirrors manus.js's manusFetchPdfStatus) ──
// One-shot check behind the "Tjek om klar" button: does the file exist, and
// when was it last written? Same-origin HEAD via siteFileStatus
// (site-utils.js) — on the server a file's Last-Modified only changes when
// that file is actually rewritten.
async function koordFetchPdfStatus(path) {
  const { exists, date, checkFailed } = await siteFileStatus(path);
  return {
    date,
    confirmedAbsent: !exists && !checkFailed,
    checkFailed: checkFailed || (exists && !date),
  };
}

// Embedded config plus this tab's own saves (same shadow as manus.js's
// configOverride), so the Arkivering guide reflects a change without a reload.
function koordConfig() {
  return Object.assign({}, (typeof CONFIG_DATA !== 'undefined' ? CONFIG_DATA : {}), siteLoadOverride('config') || {});
}

function koordSaveConfigOverride(flags) {
  siteSaveOverride('config', Object.assign({}, siteLoadOverride('config') || {}, flags));
}

function koordCurrentFolder() {
  return koordConfig().currentProductionFolder || '';
}

function koordPdfReferenceUrl() {
  const folder = koordCurrentFolder();
  return folder ? `archive/${folder}/manus.pdf` : null;
}

// "19.10.2026 kl. 12:31" (Copenhagen time).
function koordFormatDateTime(date) {
  const datePart = date.toLocaleDateString('da-DK', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Copenhagen' });
  const timePart = date.toLocaleTimeString('da-DK', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Copenhagen' });
  return `${datePart} kl. ${timePart}`;
}

// ── Small helpers ────────────────────────────────────────────
// UTF-8-safe text -> base64, for siteUploadFile (which expects raw base64,
// no "data:...;base64," prefix) — btoa() alone chokes on non-Latin1
// characters (æøå), and a scenes.json snapshot is easily too large for a
// spread-based one-shot String.fromCharCode call, hence the chunked loop.
function koordTextToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// "MatRevy_2026" -> "MatRevy 2026" — just a starting-point guess for the
// closing year's archive-entry display name, freely editable in the modal.
function koordGuessNameFromFolder(folder) {
  return folder.replace(/_/g, ' ').trim();
}

// "MatRevy_2026" -> "MatRevy_2027" — increments the first 4-digit run found
// in the folder name, a starting-point guess for the new production folder,
// freely editable in the modal. Falls back to the bare folder name (with no
// suggested change) if no 4-digit year is found in it.
function koordSuggestNextFolder(folder) {
  const m = folder.match(/\d{4}/);
  if (!m) return folder;
  const nextYear = String(Number(m[0]) + 1);
  return folder.slice(0, m.index) + nextYear + folder.slice(m.index + m[0].length);
}

// Prefill guess for "Start ny revy"'s own folder field. The normal case is
// right after "Afslut revyen" already cleared currentProductionFolder, so
// there's no active folder left to increment from — falls back to the
// newest Arkiv year's own folder instead (koordCloseYear always creates or
// reuses one for the folder it just closed, and saveArchiveYears keeps this
// page's own override cache fresh, so this reflects that closed year
// immediately, no reload needed). Only when Arkiv has no years at all (a
// brand-new deploy) does this come back empty.
function koordGuessNextProductionFolder(currentFolder) {
  if (currentFolder) return koordSuggestNextFolder(currentFolder);
  const years = getEffectiveArchiveYears();
  if (!years.length) return '';
  const newest = years.slice().sort((a, b) => b.year - a.year)[0];
  return koordSuggestNextFolder(newest.folder);
}

function koordPillBtn(label, variant) {
  const btn = el('button', variant || 'site-btn-warm', label);
  btn.type = 'button';
  return btn;
}

// ── Arkiv section (edit/delete data/archive.json years) ──
// The card itself only ever shows one button — Rediger, opening a dropdown
// picker (same primitive as Manus's own "Manus" quick-link picker) that
// lists every existing year. No year list is ever shown directly on this
// page, and there's no "+ Tilføj" here — every entry a Koordinator admin
// needs already gets created automatically by koordCloseYear/
// koordStartNewYear (see openKoordYearEditor's own comment); a year outside
// that (e.g. hand-fixing a much older entry) is still addable via Arkiv's
// own page.
function renderArkivSection() {
  const container = document.getElementById('koord-arkiv-body');
  if (!container) return;
  container.textContent = '';

  container.appendChild(el('span', null, 'Rediger arkivet.'));

  const editBtn = el('button', 'btn-small', 'Rediger');
  editBtn.type = 'button';
  editBtn.addEventListener('click', () => openArkivYearPicker(editBtn));
  container.appendChild(editBtn);
}

// Dropdown popup listing every year (newest first), same primitive as
// manus.js's "Manus" quick-link cast picker (siteOpenDropdownPicker).
// Picking a year opens the editor for that entry.
function openArkivYearPicker(anchor) {
  const years = getEffectiveArchiveYears().slice().sort((a, b) => b.year - a.year);
  const options = years.map((y) => ({ value: y.folder, label: y.name }));
  siteOpenDropdownPicker(anchor, options, null, (value) => {
    const entry = getEffectiveArchiveYears().find((y) => y.folder === value);
    if (entry) openKoordYearEditor(entry);
  });
}

// Near-duplicate of archive.js's openYearEditor(existing) (see file header
// for why it's not cross-file-reused), trimmed down per Koordinator's own
// simpler needs: no cover-image preview (just a link to the current file),
// no manuscript upload (manusPdf is always the CI-generated
// archive/<folder>/manus.pdf, derived automatically — see
// scripts/generate-pdfs.js), and X-close/green-Gem-pill chrome instead of
// the shared edit-modal's Annuller/blue-Gem pair. Edit-only — Koordinator's
// own picker (openArkivYearPicker above) never offers "+ Tilføj"; adding a
// year here would duplicate koordCloseYear/koordStartNewYear's own
// guarded-create logic for no real benefit, since every entry a Koordinator
// admin needs already gets created automatically by those two flows.
function openKoordYearEditor(existing) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Rediger årgang');
  modal.classList.add('site-modal-md', 'koord-year-edit-modal');

  const group = el('div', 'koord-year-edit-group');

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.placeholder = 'MatRevy 2024';
  nameInput.value = existing.name;

  const yearInput = document.createElement('input');
  yearInput.type = 'number';
  yearInput.min = '1900';
  yearInput.max = '2100';
  yearInput.value = String(existing.year);

  const nameYearRow = el('div', 'koord-year-edit-row');
  nameYearRow.appendChild(siteEditField('Navn', nameInput));
  nameYearRow.appendChild(siteEditField('Årstal', yearInput));
  group.appendChild(nameYearRow);

  const coverInput = document.createElement('input');
  coverInput.type = 'file';
  coverInput.accept = 'image/*';
  coverInput.className = 'site-file-input';
  let pendingCover = null;
  coverInput.addEventListener('change', () => {
    pendingCover = coverInput.files[0] || null;
  });
  const coverRow = el('div', 'koord-year-edit-file-row');
  coverRow.appendChild(coverInput);
  if (existing.coverImage) {
    // .btn-small — same treatment as this page's own "Gå til Manus-siden"
    // link and Wiki's attachment links, rather than a plain blue &lt;a&gt;.
    const coverLink = document.createElement('a');
    coverLink.target = '_blank';
    coverLink.rel = 'noopener';
    coverLink.textContent = 'Nuværende cover-foto';
    coverLink.className = 'btn-small';
    coverLink.href = existing.coverImage;
    coverRow.appendChild(coverLink);
  }
  group.appendChild(siteEditField('Cover-foto (kvadratisk billede anbefalet)', coverRow));

  const youtubeInput = document.createElement('input');
  youtubeInput.type = 'url';
  youtubeInput.placeholder = 'https://www.youtube.com/watch?v=...';
  youtubeInput.value = existing.youtubeUrl || '';
  group.appendChild(siteEditField('Link til YouTube', youtubeInput));

  const spotifyInput = document.createElement('input');
  spotifyInput.type = 'url';
  spotifyInput.placeholder = 'https://open.spotify.com/album/...';
  spotifyInput.value = existing.spotifyUrl || '';
  group.appendChild(siteEditField('Link til Spotify', spotifyInput));

  const driveInput = document.createElement('input');
  driveInput.type = 'url';
  driveInput.placeholder = 'https://drive.google.com/drive/folders/...';
  driveInput.value = existing.driveUrl || '';
  group.appendChild(siteEditField('Link til Google Drive', driveInput));

  form.appendChild(group);

  const progress = el('div', 'koord-progress');
  form.appendChild(progress);

  const save = koordPillBtn('Gem', 'site-btn-success');

  const del = el('button', 'site-btn-danger edit-actions-left', 'Slet');
  del.type = 'button';
  del.addEventListener('click', () => { close(); openDeleteArchiveYearConfirm(existing); });
  actions.appendChild(del);
  actions.appendChild(save);

  save.addEventListener('click', async () => {
    error.textContent = '';
    const name = nameInput.value.trim();
    if (!name) { error.textContent = 'Navnet er påkrævet.'; return; }

    const year = parseInt(yearInput.value, 10);
    if (!Number.isInteger(year) || year < 1900 || year > 2100) {
      error.textContent = 'Angiv et gyldigt årstal (1900-2100).';
      return;
    }

    const current = getEffectiveArchiveYears();
    const folder = existing.folder; // stable, never re-derived from name/year

    if (pendingCover && pendingCover.size > ARCHIVE_MAX_UPLOAD_BYTES) {
      error.textContent = `Filen "${pendingCover.name}" er for stor (maks. 5 MB).`;
      return;
    }

    // manusPdf is never uploaded here — it's always the CI-generated file in
    // the year's own archive folder (scripts/generate-pdfs.js keeps it
    // fresh on every "Generér PDF'er" run in Manus).
    const entryDraft = {
      year,
      name,
      folder,
      coverImage: existing.coverImage || '',
      youtubeUrl: youtubeInput.value.trim(),
      spotifyUrl: spotifyInput.value.trim(),
      driveUrl: driveInput.value.trim(),
      manusPdf: `archive/${folder}/manus.pdf`,
    };

    save.disabled = true;

    if (pendingCover) {
      progress.textContent = 'Gemmer cover-foto…';
      const blob = await compressCoverImage(pendingCover);
      const dataUrl = await readFileAsDataURL(blob);
      const path = buildArchivePath(folder, 'cover');
      const result = await siteUploadFile(path, stripDataUrlPrefix(dataUrl));
      if (!result.ok) {
        save.disabled = false;
        progress.textContent = '';
        error.textContent = result.message;
        return;
      }
      entryDraft.coverImage = path;
    }
    progress.textContent = '';

    const next = current.map((e) => (e.folder === existing.folder ? entryDraft : e));

    const result = await saveArchiveYears(next);
    if (result.ok) {
      progress.textContent = 'Gemt!';
      save.textContent = 'Gemt';
      setTimeout(close, 1400);
    } else {
      save.disabled = false;
      error.textContent = result.message;
    }
  });

  nameInput.focus();
}

// Small custom confirm (not native confirm()) — matches the site's now-usual
// pattern for a destructive action (Wiki's openDeleteChapterConfirm,
// Kalender's openDeleteConfirm), rather than archive.js's older confirm()
// call which this replaces the intent of for Koordinator's own delete path.
function openDeleteArchiveYearConfirm(entry) {
  const { modal, form, error, actions, close } = siteOpenEditModal(`Slet "${entry.name}"?`);
  modal.classList.add('site-confirm-modal');

  form.appendChild(el('p', 'koord-arkiv-confirm-text', 'De tilhørende filer bliver ikke slettet.'));

  const cancelBtn = koordPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);

  const confirmBtn = koordPillBtn('Slet', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    const next = getEffectiveArchiveYears().filter((e) => e.folder !== entry.folder);
    const result = await saveArchiveYears(next);
    if (result.ok) {
      close();
    } else {
      error.textContent = result.message || 'Kunne ikke slette årgangen.';
      cancelBtn.disabled = false;
      confirmBtn.disabled = false;
    }
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// ── Close-year sequence ──────────────────────────────────────
// Runs the steps of a Manus year-close in order, reporting progress via
// onProgress(text) before each step starts. Throws (with a Danish message)
// on the first failing step — every step here is either a pure read, a
// guarded-idempotent create, or a plain overwrite of a known target shape,
// so it's always safe to just fix the problem and re-run the whole sequence
// rather than needing any rollback logic (see the plan's own note on this).
// The snapshot is the one overwrite that would hurt: a re-run after Manus
// was emptied sends empty files, which the server ignores when it already
// has a snapshot with content (handle_upload).
//
// Deliberately does NOT pick a new production folder — it only closes the
// current one (clears currentProductionFolder back to '', which
// manus_current_production_folder() server-side treats as "no active
// production", blocking manuscripts_create). Starting the next production
// is a separate, explicit step — see koordStartNewYear below — so an admin
// can close a revy without immediately having to name the next one.
async function koordCloseYear({ closingFolder, closingName, closingYear }, onProgress) {
  onProgress('Henter nuværende scenes.json og cast.json...');
  const rawBase = '/';
  const [scenesText, castText] = await Promise.all([
    fetch(rawBase + 'data/scenes.json', { cache: 'no-store' })
      .then((r) => { if (!r.ok) throw new Error('Kunne ikke hente data/scenes.json.'); return r.text(); }),
    fetch(rawBase + 'data/cast.json', { cache: 'no-store' })
      .then((r) => { if (!r.ok) throw new Error('Kunne ikke hente data/cast.json.'); return r.text(); }),
  ]);

  const currentYears = getEffectiveArchiveYears();
  if (!currentYears.some((y) => y.folder === closingFolder)) {
    onProgress('Opretter arkiv-indgang for det afsluttende år...');
    const nextYears = currentYears.concat([{
      year: closingYear,
      name: closingName,
      folder: closingFolder,
      coverImage: '',
      youtubeUrl: '',
      spotifyUrl: '',
      driveUrl: '',
      manusPdf: `archive/${closingFolder}/manus.pdf`,
    }]);
    const archiveRes = await saveArchiveYears(nextYears);
    if (!archiveRes.ok) throw new Error(archiveRes.message || 'Kunne ikke oprette arkiv-indgangen.');
  }

  onProgress('Gemmer snapshot af scenes.json/cast.json i arkivet...');
  const scenesUpload = await siteUploadFile(`archive/${closingFolder}/snapshot/scenes.json`, koordTextToBase64(scenesText));
  if (!scenesUpload.ok) throw new Error(scenesUpload.message || 'Kunne ikke gemme snapshot af scenes.json.');
  const castUpload = await siteUploadFile(`archive/${closingFolder}/snapshot/cast.json`, koordTextToBase64(castText));
  if (!castUpload.ok) throw new Error(castUpload.message || 'Kunne ikke gemme snapshot af cast.json.');

  // Before Bosser is corrected for the next revy. The rest of what the
  // Revyster tab shows (the form, Bandet, Rekvisitten and the snapshot above)
  // stays with the revy by itself.
  onProgress('Gemmer revyens bosser på fanen Revyster...');
  await koordRevAutosave.flush();
  if (koordRevAutosave.hasUnsaved()) throw new Error('Fanen Revyster har ændringer, der ikke kunne gemmes. Prøv igen.');
  const revysterRes = await koordBudgetApi('koord_revyster_archive', { folder: closingFolder });
  if (!revysterRes.ok) throw new Error(revysterRes.message || 'Kunne ikke gemme revyens bosser.');

  // First of the steps that delete anything, since it's the one that can
  // refuse (no active budget to save the amounts on).
  onProgress('Gemmer mad-beløbene i budgettet og nulstiller Fællesspisning...');
  const faellesRes = await koordBudgetApi('faelles_archive', {});
  if (!faellesRes.ok) {
    if (faellesRes.error === 'no_active_budget') {
      throw new Error('Der er intet aktivt budget at gemme Fællesspisnings egenbetaling i. Vælg revyens budget under Budget, og prøv igen.');
    }
    if (faellesRes.error === 'mad_already_saved') {
      throw new Error('Det aktive budget har allerede mad-beløb fra en tidligere revy. Vælg denne revys budget under Budget, og prøv igen.');
    }
    throw new Error(faellesRes.message || 'Kunne ikke nulstille Fællesspisning.');
  }

  onProgress('Sletter alle filer i Teknikken...');
  const teknikRes = await koordBudgetApi('teknik_clear_all', {});
  if (!teknikRes.ok) throw new Error(teknikRes.message || 'Kunne ikke slette filerne i Teknikken.');

  onProgress('Sletter alle filer i Lydfiler...');
  const sangereRes = await koordBudgetApi('sangere_clear_all', {});
  if (!sangereRes.ok) throw new Error(sangereRes.message || 'Kunne ikke slette filerne i Lydfiler.');

  onProgress('Arkiverer fællesbeskeder og tjeklister...');
  const notesRes = await koordBudgetApi('koord_notes_archive', { folder: closingFolder, name: closingName });
  if (!notesRes.ok) throw new Error(notesRes.message || 'Kunne ikke arkivere fællesbeskeder og tjeklister.');

  // Lokalebooking files this year's sheet under the revy (the next revy
  // keeps the rooms) and deletes the signed forms; Fravær starts over
  // empty and disconnected. Pending edits are saved first so they're
  // filed with the rest.
  onProgress('Arkiverer lokalebookingen og sletter underskrevne blanketter...');
  await koordLokAutosave.flush();
  await koordFraAutosave.flush();
  if (koordLokAutosave.hasUnsaved() || koordFraAutosave.hasUnsaved()) {
    throw new Error('Lokalebooking eller Fravær har ændringer, der ikke kunne gemmes. Prøv igen.');
  }
  const lokRes = await koordBudgetApi('lokaler_archive', { folder: closingFolder, range: koordLokCurrentRange() });
  if (!lokRes.ok) throw new Error(lokRes.message || 'Kunne ikke arkivere lokalebookingen.');
  if (lokRes.data.data) {
    koordLokalerOverride = lokRes.data.data;
    siteSaveOverride('lokaler', koordLokalerOverride);
  }
  lokalerDraft = null;
  koordLokFiles = [];

  onProgress('Nulstiller Fravær...');
  const fraRes = await koordBudgetApi('fravaer_reset', {});
  if (!fraRes.ok) throw new Error(fraRes.message || 'Kunne ikke nulstille Fravær.');
  koordFraConnection = null;
  koordFraSetDoc([]);
  fravaerDraft = null;

  onProgress('Nulstiller scener og rollebesætning...');
  const resetActs = [
    { act: '1', label: 'Akt 1', scenes: [] },
    { act: '2', label: 'Akt 2', scenes: [] },
    { act: '3', label: 'Akt 3', scenes: [] },
    { act: 'E', label: 'Ekstranumre', scenes: [] },
  ];
  const manusRes = await siteSaveResource('manus', { scenes: resetActs, cast: [] });
  if (!manusRes.ok) throw new Error(manusRes.message || 'Kunne ikke nulstille manus (scenes.json/cast.json).');

  onProgress('Nulstiller indsendte manuskripter...');
  const manuscriptsRes = await siteSaveResource('manuscripts', { submissions: [] });
  if (!manuscriptsRes.ok) throw new Error(manuscriptsRes.message || 'Kunne ikke nulstille indsendte manuskripter.');

  onProgress('Lukker den aktive produktionsmappe...');
  // Turns every Boss Box toggle off in the same write: manus hidden, Manus's
  // per-type uploads and Teknikken's uploads closed. save_config() refuses to
  // turn any of them on again until "Start ny revy", which opens the uploads
  // (manus stays hidden) — see manus.js's renderAdminSettings. An
  // empty currentProductionFolder is a valid, deliberate state — see
  // save_config()'s own comment server-side and
  // manus_current_production_folder(), which treats '' as "no active
  // production" and rejects manuscripts_create with no_production_folder.
  // The guide's two "Klar til arkivering" toggles start over for next year.
  const closedConfig = { currentProductionFolder: '', pdfLinksVisibleToRevyst: false, rolesVisibleToRevyst: false, sketchUploadsClosedForRevyst: true, songUploadsClosedForRevyst: true, archiveReadyTeknik: false, archiveReadyManus: false, teknikUploadsClosed: true };
  const configRes = await siteSaveResource('config', closedConfig);
  if (!configRes.ok) throw new Error(configRes.message || 'Kunne ikke lukke produktionsmappen.');
  koordSaveConfigOverride(closedConfig);

  onProgress('Færdig!');
}

// Sets a new active production folder — the second, separate half of the
// old combined "close + start" flow (see koordCloseYear above). Run on its
// own, with no reset of scenes/cast/manuscripts, since koordCloseYear
// already did that when the previous production closed; this step just
// re-opens the door for revyst uploads under the new folder name.
//
// Also updates data/scenes.json's own top-level `production` field (e.g.
// "MatRevy 2027") — a completely different string from
// currentProductionFolder's archive-folder slug ("MatRevy_2027"), but the
// one scripts/generate-pdfs.js actually prints as \revyname{}/\revyyear{}
// on every generated PDF's title page. Left untouched by koordCloseYear
// (which only ever resets acts/cast), so without this every PDF generated
// for the new production would keep printing the old year until someone
// noticed and hand-edited the JSON.
async function koordStartNewYear(newFolder, productionName, productionYear, onProgress) {
  onProgress('Opdaterer produktionsnavn...');
  const prodRes = await siteSaveResource('production', { name: productionName, year: String(productionYear) });
  if (!prodRes.ok) throw new Error(prodRes.message || 'Kunne ikke opdatere produktionsnavnet.');

  // Formularer's own "Revy" field (and its Oversigt year filter's label)
  // sources its option list from Arkiv (ARCHIVE_DATA) — see
  // formsRevyOptions()'s own comment there, which assumes "the current
  // production always has an Arkiv entry." That used to hold automatically
  // (a folder was always hand-seeded into Arkiv before anything targeted
  // it), but koordCloseYear only ever creates an Arkiv entry for the
  // folder it's *closing*, not the one being started here — so without
  // this, a brand-new production had no Arkiv entry until it was archived
  // in turn, and nothing could target it from Formularer in the meantime
  // (confirmed live: MatRevy 2027 was unselectable in the form builder,
  // and showed as a bare "2027" — no Arkiv name to look up — in Oversigt's
  // own year filter). Guarded exactly like koordCloseYear's own
  // idempotent create, reusing the same productionName/productionYear
  // this step already collected.
  const currentYears = getEffectiveArchiveYears();
  if (!currentYears.some((y) => y.folder === newFolder)) {
    onProgress('Opretter arkiv-indgang for den nye produktion...');
    const nextYears = currentYears.concat([{
      year: productionYear,
      name: productionName,
      folder: newFolder,
      coverImage: '',
      youtubeUrl: '',
      spotifyUrl: '',
      driveUrl: '',
      manusPdf: `archive/${newFolder}/manus.pdf`,
    }]);
    const archiveRes = await saveArchiveYears(nextYears);
    if (!archiveRes.ok) throw new Error(archiveRes.message || 'Kunne ikke oprette arkiv-indgangen.');
  }

  onProgress('Skifter til den nye produktionsmappe...');
  const newConfig = { currentProductionFolder: newFolder, pdfLinksVisibleToRevyst: false, rolesVisibleToRevyst: false, sketchUploadsClosedForRevyst: false, songUploadsClosedForRevyst: false, archiveReadyTeknik: false, archiveReadyManus: false, teknikUploadsClosed: false };
  const configRes = await siteSaveResource('config', newConfig);
  if (!configRes.ok) throw new Error(configRes.message || 'Kunne ikke skifte produktionsmappe.');
  koordSaveConfigOverride(newConfig);
  // Lokalebooking opens on the new revy's sheet in this browser.
  koordLokFolder = newFolder;
  try { localStorage.setItem(KOORD_LOK_REVY_KEY, newFolder); } catch (e) { /* ignore */ }
  // And so does Revyster.
  await koordRevAutosave.flush();
  koordRevPickFolder(newFolder);
  onProgress('Færdig!');
}

// ── Guide til Arkivering ─────────────────────────────────────
// Four steps and a checklist: Teknikken and Manus each end in a "Klar til arkivering"
// toggle (config.json's archiveReadyTeknik/archiveReadyManus, shared by every
// admin), and Afslut only unlocks once both are on, since Afslut deletes
// every file in Teknikken. Re-rendered in place whenever a toggle flips.
const KOORD_READY_CONFIRM = {
  archiveReadyTeknik: {
    title: 'Er alt fra Teknikken gemt?',
    text: 'Jeg bekræfter, at alle filer i Teknikken er downloadet og gemt et andet sted, og at de må slettes, når revyen afsluttes.',
  },
  archiveReadyManus: {
    title: 'Er manus klar?',
    text: 'Jeg bekræfter, at alle rettelser er lavet i Manus, og at PDF\'erne er genereret med den endelige version.',
  },
};

function renderKoordGuide() {
  const container = document.getElementById('koord-guide-body');
  if (!container) return;
  container.textContent = '';
  const config = koordConfig();
  const folder = config.currentProductionFolder || '';

  container.appendChild(el('p', 'koord-guide-intro',
    'Følg nedenstående trin efter endt revy for at arkivere og klargøre hjemmesiden til næste år.'));

  container.appendChild(el('h3', 'koord-step-heading', 'Teknikken'));
  container.appendChild(el('p', null,
    'Alle filer i Teknikken bliver slettet, når revyen afsluttes. Hent derfor alt ned med "Download alt" på ' +
    'Teknikken-siden, og gem det et sikkert sted. Upload gerne videoerne til revyens YouTube-kanal, så de ikke går tabt.'));
  container.appendChild(koordReadyToggle('archiveReadyTeknik', config));

  container.appendChild(el('h3', 'koord-step-heading', 'Manus'));
  const manusText = el('p', null,
    'Færdiggør alle rettelser i Manus, gem og klik "Generér PDF\'er". Det genkompilerer hver scenes .tex/.pdf med den ' +
    'endelige tekst og rollebesætning og gemmer dem i arkivet.');
  const manusUpdated = el('span', null, '');
  const pdfUpdated = el('span', null, '');
  manusText.appendChild(document.createElement('br'));
  manusText.appendChild(manusUpdated);
  manusText.appendChild(document.createElement('br'));
  manusText.appendChild(pdfUpdated);
  container.appendChild(manusText);
  koordFillFileTime(manusUpdated, 'Manus blev sidst opdateret', folder ? 'data/scenes.json' : null, 'Ukendt');
  koordFillFileTime(pdfUpdated, 'PDF\'er blev sidst genereret', koordPdfReferenceUrl(), 'Endnu ikke genereret');
  container.appendChild(koordReadyToggle('archiveReadyManus', config));

  container.appendChild(el('h3', 'koord-step-heading', 'Afslut revyen'));
  container.appendChild(el('p', null,
    'Gemmer et snapshot af scener og rollebesætning i arkivet, nulstiller Manus (scener, rollebesætning og indsendte ' +
    'manuskripter), sletter alle filer i Teknikken og Lydfiler, samler årets fællesbeskeder og tjeklister i en sammenfoldet sektion ' +
    'for revyen, gemmer årets lokalebooking og oversigten over revyster under revyen (lokalerne følger med til næste år), sletter de underskrevne ' +
    'blanketter, nulstiller Fravær og dets formular, gemmer hver persons mad-beløb i det aktive budgets Stregregnskab, ' +
    'nulstiller Fællesspisning og dens formular og lukker den aktive produktionsmappe. Revyster kan derefter ikke ' +
    'længere indsende manus eller uploade til teknikken. Revyen kan først afsluttes, når Teknikken og Manus er markeret ' +
    'som klar til arkivering ovenfor.'));
  const ready = config.archiveReadyTeknik === true && config.archiveReadyManus === true;
  container.appendChild(koordGuideButton('Afslut', !folder || !ready, () => openCloseYearModal(folder)));

  container.appendChild(el('h3', 'koord-step-heading', 'Start ny revy'));
  container.appendChild(el('p', null,
    'Når revyen er afsluttet: opret den nye revy med navn, årstal og produktionsmappe. Det opretter en arkiv-indgang, ' +
    'sætter revyens navn på de genererede PDF\'er og åbner igen for, at revyster kan indsende manuskripter til Manus ' +
    'og uploade til Teknikken.'));
  // Only once the previous revy is closed (no active production folder).
  container.appendChild(koordGuideButton('Ny Revy', !!folder, () => openStartNewYearModal(folder)));

  // In its own box, so a flipped toggle above doesn't disturb an edit in it.
  const checklist = el('div');
  checklist.id = 'koord-checklist';
  container.appendChild(checklist);
  renderKoordChecklist();
}

// "<label>: <time>" from a file's Last-Modified (siteFileStatus; on the
// server it only changes when the file is rewritten).
async function koordFillFileTime(target, label, path, absentText) {
  if (!path) { target.textContent = `${label}: ${absentText}`; return; }
  target.textContent = `${label}: ...`;
  const { date, confirmedAbsent } = await koordFetchPdfStatus(path);
  target.textContent = `${label}: ${date ? koordFormatDateTime(date) : confirmedAbsent ? absentText : 'Ukendt'}`;
}

// A big centred single button, styled like the ready toggle's boxes.
function koordGuideButton(label, disabled, onClick) {
  const wrap = el('div', 'koord-guide-toggle');
  const btn = el('button', 'btn-small koord-guide-box', label);
  btn.type = 'button';
  btn.disabled = disabled;
  btn.addEventListener('click', onClick);
  wrap.appendChild(btn);
  return wrap;
}

// Big centred two-box toggle, "Ikke klar" | "Klar til arkivering" (the chosen
// one red or green), for one config flag. Picking
// Klar asks first; picking Ikke klar again doesn't.
function koordReadyToggle(key, config) {
  const on = config[key] === true;
  const wrap = el('div', 'koord-guide-toggle');
  const offBtn = el('button', 'btn-small koord-guide-box' + (on ? '' : ' active'), 'Ikke klar');
  const onBtn = el('button', 'btn-small koord-guide-box koord-guide-box-ready' + (on ? ' active' : ''), 'Klar til arkivering');
  [offBtn, onBtn].forEach((btn) => { btn.type = 'button'; wrap.appendChild(btn); });
  offBtn.setAttribute('aria-pressed', String(!on));
  onBtn.setAttribute('aria-pressed', String(on));
  onBtn.addEventListener('click', () => { if (!on) openReadyConfirmModal(key); });
  offBtn.addEventListener('click', async () => {
    if (!on) return;
    offBtn.disabled = true;
    onBtn.disabled = true;
    const result = await koordSaveReadyFlag(key, false);
    if (!result.ok) {
      offBtn.disabled = false;
      onBtn.disabled = false;
      if (result.message) siteShowToast(result.message);
    }
  });
  return wrap;
}

async function koordSaveReadyFlag(key, value) {
  const result = await siteSaveResource('config', { [key]: value });
  if (result.ok) {
    koordSaveConfigOverride({ [key]: value });
    renderKoordGuide();
  }
  return result;
}

function openReadyConfirmModal(key) {
  const copy = KOORD_READY_CONFIRM[key];
  const { modal, form, error, actions, close } = siteOpenModalWithClose(copy.title);
  modal.classList.add('site-confirm-modal');
  form.appendChild(el('p', 'koord-arkiv-confirm-text', copy.text));

  const confirmBtn = koordPillBtn('Klar til arkivering', 'site-btn-warm');
  confirmBtn.addEventListener('click', async () => {
    error.textContent = '';
    confirmBtn.disabled = true;
    const result = await koordSaveReadyFlag(key, true);
    if (result.ok) {
      close();
    } else {
      if (result.message) error.textContent = result.message;
      confirmBtn.disabled = false;
    }
  });
  actions.appendChild(confirmBtn);
}

// ── Tjekliste efter Ny Revy ──────────────────────────────────
// The guide's last section: what neither Afslut nor Ny Revy changes, so it's
// still last year's. The one part of the guide that is edited on the page
// (pencil, then the check mark saves everything at once), from the private
// koord_checklist_read/_save actions. Nothing to tick off is saved.
// Until it has been saved once, this is the list.
const KOORD_CHECKLIST_DEFAULT = {
  intro: 'Disse ting følger med fra sidste revy og skal rettes i hånden:',
  items: [
    { id: 'adgangskoder', title: 'Adgangskoder', text: 'skift dem for satyr, revyst og boss på kortet her på siden.' },
    { id: 'budget', title: 'Budget', text: 'opret det nye budget, og vælg det som aktivt, på kortet her på siden.' },
    { id: 'masterplan', title: 'Masterplan', text: 'opret en plan for det nye år på fanen her på siden.' },
    { id: 'forside', title: 'Forside', text: 'ret bosserne, og slet gamle opslag.' },
    { id: 'kalender', title: 'Kalender', text: 'tilføj de nye datoer, og ret Revyperiode og Revyugen.' },
    { id: 'formularer', title: 'Formularer', text: 'luk sidste års formularer, og lav de nye. Forbind derefter Revyster, Fravær og Fællesspisning til dem.' },
    { id: 'manus', title: 'Manus', text: 'ret Medvirkende, Ordliste og QR-koder på fanen Program. QR-koden til sangene skal pege på den nye revys mappe.' },
    { id: 'ideer', title: 'Idéer', text: 'slet de idéer på Manus, der er blevet brugt. Vis siden som revyst for at se dem.' },
    { id: 'program', title: 'Program', text: 'slet sidste års tekst.' },
    { id: 'bandet', title: 'Bandet', text: 'tjek, at "Aktiv mappe" nederst på siden er den nye revy.' },
  ],
};
let koordChecklist = null;           // {rev, intro, items: [{id, title, text}]} as last seen saved
let koordChecklistDraft = null;      // {intro, items} being edited, while in edit mode
let koordChecklistState = 'loading'; // 'loading' | 'ready' | 'failed'
let koordChecklistSaving = false;
let koordChecklistDragItem = null;   // the draft line being dragged by its handle

if (typeof siteRegisterUnsavedCheck === 'function') {
  siteRegisterUnsavedCheck(() => koordChecklistDraft !== null
    && !koordSame(koordChecklistDraft, { intro: koordChecklist.intro, items: koordChecklist.items }));
}

function koordChecklistFromServer(data) {
  return {
    rev: data.rev,
    intro: data.items ? data.intro : KOORD_CHECKLIST_DEFAULT.intro,
    items: data.items || KOORD_CHECKLIST_DEFAULT.items,
  };
}

async function koordLoadChecklist() {
  // Back on the tab with an unfinished edit: koordChecklist is what the draft
  // started from, which the merge on save needs.
  if (koordChecklistDraft) return;
  koordChecklistState = 'loading';
  renderKoordChecklist();
  const result = await koordBudgetApi('koord_checklist_read', {});
  if (result.ok) koordChecklist = koordChecklistFromServer(result.data);
  koordChecklistState = result.ok ? 'ready' : 'failed';
  renderKoordChecklist();
}

function renderKoordChecklist() {
  const container = document.getElementById('koord-checklist');
  if (!container) return;
  container.textContent = '';
  const editing = koordChecklistDraft !== null;

  const head = el('div', 'koord-checklist-head');
  head.appendChild(el('h3', 'koord-step-heading koord-step-heading-first', 'Tjekliste efter Ny Revy'));
  const toggle = siteEditToggle(editing, () => {
    if (editing) { koordSaveChecklist(); return; }
    koordChecklistDraft = { intro: koordChecklist.intro, items: koordChecklist.items.map((item) => ({ ...item })) };
    renderKoordChecklist();
  }, { editLabel: 'Rediger', doneLabel: 'Gem og afslut redigering' });
  toggle.disabled = koordChecklistState !== 'ready' || koordChecklistSaving;
  head.appendChild(toggle);
  container.appendChild(head);

  if (koordChecklistState !== 'ready') {
    container.appendChild(el('p', 'koord-status-value', koordChecklistState === 'loading'
      ? 'Indlæser…'
      : 'Kunne ikke hente tjeklisten.'));
    return;
  }

  if (!editing) {
    if (koordChecklist.intro) container.appendChild(el('p', null, koordChecklist.intro));
    if (!koordChecklist.items.length) {
      container.appendChild(el('p', 'site-empty', 'Ingen punkter endnu.'));
      return;
    }
    const list = el('ul', 'koord-guide-list');
    koordChecklist.items.forEach(({ title, text }) => {
      const item = el('li');
      if (title) item.appendChild(el('strong', null, title));
      if (text) item.append(title ? `: ${text}` : text);
      list.appendChild(item);
    });
    container.appendChild(list);
    return;
  }

  container.appendChild(koordChecklistTextField(koordChecklistDraft, 'intro', 'Tekst over listen'));
  koordChecklistDraft.items.forEach((item) => container.appendChild(koordBuildChecklistRow(item)));

  const addRow = el('div', 'koord-checklist-add');
  const addBtn = koordLokAddPlus('Tilføj punkt', () => koordAddChecklistItem(null));
  addBtn.disabled = koordChecklistSaving;
  addRow.appendChild(addBtn);
  // Drop tail: dropping here moves the dragged line to the end.
  koordWireDropHighlight(addRow, () => {
    if (koordChecklistDragItem) koordMoveDraftItem(koordChecklistDraft.items, koordChecklistDragItem, null, renderKoordChecklist);
  });
  container.appendChild(addRow);

  // Only possible once the fields are on the page.
  container.querySelectorAll('textarea').forEach(koordAutoGrow);
}

// A field that wraps and grows with its text, but holds a single line.
function koordChecklistTextField(target, key, placeholder) {
  const field = document.createElement('textarea');
  field.className = 'site-inline-field koord-checklist-text';
  field.rows = 1;
  field.maxLength = 1000;
  field.value = target[key];
  field.placeholder = placeholder;
  field.setAttribute('aria-label', placeholder);
  field.readOnly = koordChecklistSaving;
  field.addEventListener('input', () => {
    // Pasted line breaks.
    if (/[\r\n]/.test(field.value)) field.value = field.value.replace(/\s*[\r\n]+\s*/g, ' ');
    target[key] = field.value;
    koordAutoGrow(field);
  });
  field.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  return field;
}

function koordBuildChecklistRow(item) {
  const row = el('div', 'koord-checklist-row');
  row.dataset.itemId = item.id;

  // Only the handle is draggable, so the fields keep normal text selection.
  const handle = el('span', 'boss-manage-drag-handle', '⠿');
  handle.title = 'Træk for at flytte';
  handle.draggable = !koordChecklistSaving;
  handle.addEventListener('dragstart', (e) => {
    koordChecklistDragItem = item;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', item.id);
    const ghost = koordMpGetDragImageEl();
    ghost.replaceChildren(el('div', 'koord-mp-drag-image-line', item.title.trim() || item.text.trim() || 'Punkt'));
    e.dataTransfer.setDragImage(ghost, 12, 16);
  });
  handle.addEventListener('dragend', () => { koordChecklistDragItem = null; });
  row.appendChild(handle);
  koordWireDropHighlight(row, () => {
    if (koordChecklistDragItem && koordChecklistDragItem !== item) {
      koordMoveDraftItem(koordChecklistDraft.items, koordChecklistDragItem, item, renderKoordChecklist);
    }
  });

  const title = document.createElement('input');
  title.type = 'text';
  title.className = 'site-inline-field koord-checklist-title';
  title.value = item.title;
  title.maxLength = 200;
  title.placeholder = 'Titel';
  title.setAttribute('aria-label', 'Titel');
  title.readOnly = koordChecklistSaving;
  title.addEventListener('input', () => { item.title = title.value; });
  row.appendChild(title);

  const text = koordChecklistTextField(item, 'text', 'Beskrivelse');
  // Enter goes on to a new line below, like in a checklist note.
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && !koordChecklistSaving) koordAddChecklistItem(item);
  });
  row.appendChild(text);

  const remove = koordLokRemoveBtn('Fjern punkt', () => {
    const drop = () => {
      koordChecklistDraft.items = koordChecklistDraft.items.filter((other) => other !== item);
      renderKoordChecklist();
    };
    if (item.title.trim() || item.text.trim()) {
      koordMpDeleteConfirm(`Fjern "${item.title.trim() || 'punktet'}"?`, 'Punktet fjernes, når du gemmer med fluebenet.', drop);
    } else {
      drop();
    }
  });
  remove.setAttribute('aria-label', 'Fjern punkt');
  remove.disabled = koordChecklistSaving;
  row.appendChild(remove);
  return row;
}

// Adds an empty line below `after` (or last) and puts the cursor in it.
function koordAddChecklistItem(after) {
  const { items } = koordChecklistDraft;
  const item = { id: koordLoginNewId(), title: '', text: '' };
  items.splice(after ? items.indexOf(after) + 1 : items.length, 0, item);
  renderKoordChecklist();
  document.querySelector(`#koord-checklist [data-item-id="${item.id}"] .koord-checklist-title`)?.focus();
}

// Saves the whole list, with the rev it was built on. If someone else saved
// in the meantime (409 stale), theirs is merged in line by line, like the
// documents above. A line emptied of all text is removed.
async function koordSaveChecklist() {
  let mine = {
    intro: koordChecklistDraft.intro.trim(),
    items: koordChecklistDraft.items
      .map(({ id, title, text }) => ({ id, title: title.trim(), text: text.trim() }))
      .filter((item) => item.title || item.text),
  };
  let base = koordChecklist;
  if (koordSame(mine, { intro: base.intro, items: base.items })) {
    koordChecklistDraft = null;
    renderKoordChecklist();
    return;
  }
  koordChecklistSaving = true;
  renderKoordChecklist();
  const ctx = { tookTheirs: false, conflicts: 0 };
  let result;
  for (let attempt = 1; ; attempt++) {
    result = await koordBudgetApi('koord_checklist_save', { ...mine, rev: base.rev });
    if (result.ok || result.error !== 'stale' || attempt >= KOORD_MERGE_ATTEMPTS) break;
    const read = await koordBudgetApi('koord_checklist_read', {});
    if (!read.ok) { result = read; break; }
    const theirs = koordChecklistFromServer(read.data);
    mine = {
      intro: koordMergeValue(base.intro, mine.intro, theirs.intro, ctx),
      items: koordMergeList(base.items, mine.items, theirs.items, ctx),
    };
    base = theirs;
  }
  koordChecklistSaving = false;
  if (result.ok) {
    koordChecklist = koordChecklistFromServer(result.data);
    koordChecklistDraft = null;
    if (ctx.conflicts || ctx.tookTheirs) koordMergeToast('Tjeklisten er', ctx);
    else siteShowToast('Gemt');
  } else if (result.message) {
    siteShowToast(result.message);
  }
  renderKoordChecklist();
}

// ── Modals ────────────────────────────────────────────────────
// Opened by the "Afslut revyen" subtitle's "Afslut" button — archives the
// current production, clears Teknikken and closes it (see koordCloseYear
// above). Only reachable once the guide's Teknikken and Manus sections are
// marked ready (renderKoordGuide), and is itself the "are you sure" step.
// Deliberately does
// NOT pick a new production folder — that's "Start ny revy" below, a
// separate step so closing a revy doesn't force naming the next one in the
// same breath.
function openCloseYearModal(closingFolder) {
  const { modal, form, error, actions } = siteOpenModalWithClose('Afslut revyen?');
  modal.classList.add('koord-close-year-modal');
  modal.classList.add('site-confirm-modal');

  const intro = el('p', 'koord-modal-intro',
    `Dette gemmer et snapshot af den nuværende produktion ("${closingFolder}") i arkivet, nulstiller Manus (scener, rollebesætning, indsendte manuskripter) og lukker den aktive produktionsmappe. Revyster kan herefter ikke indsende manuskripter eller uploade til Teknikken, før en ny revy startes.`);
  form.appendChild(intro);
  form.appendChild(el('p', 'koord-modal-warning',
    'Alle filer i Teknikken og Lydfiler og alle underskrevne blanketter slettes permanent, og Fravær og Fællesspisning nulstilles. Det kan ikke fortrydes.'));
  // Which budget that is matters: it may already be switched to next year's.
  const budgetLine = el('p', 'koord-modal-intro', 'Mad-beløbene fra Fællesspisning gemmes i det aktive budget.');
  form.appendChild(budgetLine);
  koordBudgetApi('budget_read', {}).then((result) => {
    if (!result.ok) return;
    const active = (result.data.years || []).find((y) => y.budgetId === result.data.activeBudgetId);
    budgetLine.textContent = active
      ? `Mad-beløbene fra Fællesspisning gemmes i det aktive budget ("${active.label}").`
      : 'Der er intet aktivt budget. Hvis Fællesspisning har en egenbetaling, skal du vælge revyens budget først.';
  });

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.value = koordGuessNameFromFolder(closingFolder);
  form.appendChild(siteEditField('Afsluttende års navn (til arkivet)', nameInput));

  const yearInput = document.createElement('input');
  yearInput.type = 'number';
  yearInput.min = '1900';
  yearInput.max = '2100';
  const yearMatch = closingFolder.match(/\d{4}/);
  yearInput.value = yearMatch ? yearMatch[0] : '';
  form.appendChild(siteEditField('Afsluttende års årstal', yearInput));

  const progress = el('div', 'koord-progress');
  form.appendChild(progress);

  const confirmBtn = koordPillBtn('Afslut revyen', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    error.textContent = '';
    const closingName = nameInput.value.trim();
    const closingYear = Number(yearInput.value);

    if (!closingName) { error.textContent = 'Angiv et navn til det afsluttende år.'; return; }
    if (!Number.isInteger(closingYear) || closingYear < 1900 || closingYear > 2100) {
      error.textContent = 'Angiv et gyldigt årstal.';
      return;
    }

    confirmBtn.disabled = true;
    try {
      await koordCloseYear(
        { closingFolder, closingName, closingYear },
        (text) => { progress.textContent = text; }
      );
      // koordCloseYear saved the new config into the override shadow.
      renderKoordGuide();
      renderKoordManusSection();
      progress.textContent = 'Revyen er afsluttet, og produktionsmappen er lukket.';
      siteShowToast('Revyen er afsluttet');
      confirmBtn.hidden = true;
    } catch (e) {
      error.textContent = e.message || 'Der opstod en fejl. Det er trygt at prøve igen. Allerede fuldførte trin gentages uden problemer.';
      confirmBtn.disabled = false;
    }
  });

  actions.appendChild(confirmBtn);
}

// Opened by the "Start ny revy" subtitle's "Start" button — the second,
// separate half of the old combined close+start flow (see
// koordStartNewYear above). `currentFolder` is whatever's active right now
// (usually '' after "Afslut revyen" has run, but not enforced — an admin
// can also use this to rename/redirect the active production without
// closing it first, hence the warning below when one's already set).
function openStartNewYearModal(currentFolder) {
  const { modal, form, error, actions, close } = siteOpenEditModal('Start ny revy');
  modal.classList.add('koord-close-year-modal');

  const intro = el('p', 'koord-modal-intro', currentFolder
    ? `Der er allerede en aktiv produktionsmappe ("${currentFolder}"). Dette skifter til en ny uden at arkivere eller nulstille den nuværende. Brug "Afslut revyen" først, medmindre du er sikker på at det ikke er nødvendigt.`
    : 'Gør en ny mappe til den aktive produktion, så revyster igen kan indsende manuskripter til Manus.');
  form.appendChild(intro);

  const guessedFolder = koordGuessNextProductionFolder(currentFolder);
  const guessedYearMatch = guessedFolder.match(/\d{4}/);
  const guessedYear = guessedYearMatch ? guessedYearMatch[0] : '';

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  // "MatRevy <year>" matches archive.json's own naming convention for every
  // historical entry ("MatRevy 2026", "MatRevy 2025", ...) — sent to the
  // server as-is (not rebuilt from the Årstal field below), a jubilee year
  // wants something else, freely editable like every other guessed field
  // on this page.
  nameInput.value = guessedYear ? `MatRevy ${guessedYear}` : 'MatRevy';
  const yearInput = document.createElement('input');
  yearInput.type = 'number';
  yearInput.min = '1900';
  yearInput.max = '2100';
  yearInput.value = guessedYear;
  // Same 2:1 side-by-side row as openKoordYearEditor's own Navn/Årstal
  // pair (koord-year-edit-row, reused verbatim — already exactly this
  // ratio, collapsing to stacked on mobile).
  const nameYearRow = el('div', 'koord-year-edit-row');
  nameYearRow.appendChild(siteEditField('Navn', nameInput));
  nameYearRow.appendChild(siteEditField('Årstal', yearInput));
  form.appendChild(nameYearRow);

  const newFolderInput = document.createElement('input');
  newFolderInput.type = 'text';
  newFolderInput.value = guessedFolder;
  form.appendChild(siteEditField('Ny produktionsmappe', newFolderInput));

  const progress = el('div', 'koord-progress');
  form.appendChild(progress);

  const cancelBtn = koordPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);

  const confirmBtn = koordPillBtn('Start ny revy', 'site-btn-success');
  confirmBtn.addEventListener('click', async () => {
    error.textContent = '';
    const productionName = nameInput.value.trim();
    const productionYear = Number(yearInput.value);
    const newFolder = newFolderInput.value.trim();

    if (!productionName) { error.textContent = 'Angiv revyens navn.'; return; }
    if (!Number.isInteger(productionYear) || productionYear < 1900 || productionYear > 2100) {
      error.textContent = 'Angiv et gyldigt årstal.';
      return;
    }
    if (!/^[A-Za-z0-9_-]+$/.test(newFolder)) {
      error.textContent = 'Produktionsmappen må kun indeholde bogstaver, tal, "_" og "-".';
      return;
    }
    if (newFolder === currentFolder) {
      error.textContent = 'Den nye produktionsmappe skal være forskellig fra den nuværende.';
      return;
    }

    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    try {
      await koordStartNewYear(newFolder, productionName, productionYear, (text) => { progress.textContent = text; });
      renderKoordGuide();
      renderKoordManusSection();
      progress.textContent = `Ny produktionsmappe startet (${newFolder}).`;
      siteShowToast('Ny produktionsmappe startet');
      cancelBtn.textContent = 'Luk';
      cancelBtn.disabled = false;
    } catch (e) {
      error.textContent = e.message || 'Der opstod en fejl. Det er trygt at prøve igen.';
      cancelBtn.disabled = false;
      confirmBtn.disabled = false;
    }
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// Note: the "Vis PDF'er for revyster" toggle that used to live here has
// moved to the bottom of manus.html (js/manus.js's
// manusRenderPdfVisibilityToggle, admin-only) — its natural home, since it
// governs what that page shows revyst-level visitors, not something
// Koordinator-specific.

// ── Merge on save (Masterplan, Lokalebooking) ─────────────────
// Both auto-save a whole document built from a local draft, so a tab left
// open (another device, yesterday's tab) would otherwise overwrite every
// change saved since with its old copy. Instead each save reads the live
// file (resource_read), three-way merges base (what this tab last knew the
// server had) / mine (the draft) / theirs (live), and saves with the read's
// sha as baseSha, re-reading on a 409. Per value: only one side changed →
// that side; both changed the same value → mine, counted in
// ctx.conflicts. Lists merge per item by id (adds and removals from both
// sides kept; a removal loses to an edit on the other side) and keep my
// order unless only they reordered. ctx.tookTheirs says whether anything
// of theirs came in, so the page knows to re-render.
const KOORD_MERGE_ATTEMPTS = 3;

function koordSame(a, b) {
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
}

function koordMergeValue(b, m, t, ctx) {
  if (koordSame(m, t) || koordSame(t, b)) return m;
  if (koordSame(m, b)) { ctx.tookTheirs = true; return t; }
  ctx.conflicts++;
  return m;
}

// Field-by-field merge of one object (a row); keys in mine's order, then
// any only theirs has.
function koordMergeFields(b, m, t, ctx) {
  const out = {};
  const keys = [...Object.keys(m), ...Object.keys(t).filter((k) => !(k in m))];
  for (const k of keys) {
    const v = koordMergeValue((b || {})[k], m[k], t[k], ctx);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function koordMergeList(base, mine, theirs, ctx, mergeItem = koordMergeFields) {
  const index = (list) => new Map((list || []).map((x) => [x.id, x]));
  const B = index(base);
  const M = index(mine);
  const T = index(theirs);
  const merged = new Map();
  for (const id of new Set([...M.keys(), ...T.keys(), ...B.keys()])) {
    const b = B.get(id);
    const m = M.get(id);
    const t = T.get(id);
    if (!m && !t) continue;
    if (!m || !t) {
      const kept = m || t;
      // Added on one side, or removed on one side while the other edited it → keep.
      if (!b || !koordSame(kept, b)) {
        merged.set(id, kept);
        if (t && !m) ctx.tookTheirs = true;
      } else if (m && !t) {
        ctx.tookTheirs = true; // their removal wins over my untouched copy
      }
      continue;
    }
    merged.set(id, mergeItem(b, m, t, ctx));
  }
  // Order: mine, unless only they moved items they share with base.
  const order = (list, keep) => JSON.stringify((list || []).map((x) => x.id).filter((id) => keep.has(id)));
  const moved = (list, side) => {
    const common = new Set([...B.keys()].filter((id) => side.has(id)));
    return order(list, common) !== order(base, common);
  };
  const useTheirs = moved(theirs, T) && !moved(mine, M);
  if (useTheirs) ctx.tookTheirs = true;
  const primary = (useTheirs ? theirs : mine) || [];
  const secondary = (useTheirs ? mine : theirs) || [];
  const ids = primary.map((x) => x.id).filter((id) => merged.has(id));
  // Items only the other side has go in after the item they follow there.
  let prev = null;
  for (const x of secondary) {
    if (merged.has(x.id) && !ids.includes(x.id)) ids.splice(prev === null ? 0 : ids.indexOf(prev) + 1, 0, x.id);
    if (ids.includes(x.id)) prev = x.id;
  }
  return ids.map((id) => merged.get(id));
}

// Read → merge → save with baseSha, retried on a 409. `merge(liveData, ctx)`
// returns the payload to save, or a string (error message). Resolves to
// {ok:true, payload, ctx} or the failed result.
async function koordSaveMerged(resource, merge) {
  for (let attempt = 1; ; attempt++) {
    const read = await siteReadResource(resource);
    if (!read.ok) return read;
    const ctx = { tookTheirs: false, conflicts: 0 };
    const payload = merge(read.data, ctx);
    if (typeof payload === 'string') return { ok: false, message: payload };
    const result = await siteSaveResource(resource, { ...payload, baseSha: read.sha });
    if (result.ok) return { ok: true, payload, ctx };
    if (!result.conflict || attempt >= KOORD_MERGE_ATTEMPTS) return result;
  }
}

function koordMergeToast(what, ctx) {
  if (ctx.conflicts) siteShowToast(`${what} gemt (en anden havde ændret de samme felter, din version er brugt)`);
  else if (ctx.tookTheirs) siteShowToast(`${what} gemt med ændringer fra en anden`);
}

// ── Masterplan and Fravær are read with the login ─────────────
// Neither is public, so they aren't embedded like the page's other data:
// each card reads its document (resource_read) the first time it's shown,
// with this in its place until then. `onLoaded(data)` stores the document;
// the card is then rebuilt by `rebuild()` if it's still on the page.
async function koordLoadDocInto(mount, resource, onLoaded, rebuild) {
  mount.textContent = '';
  const text = el('p', 'koord-lok-empty', 'Henter...');
  mount.appendChild(text);
  const read = siteIsFileProtocol()
    ? { ok: false, message: 'Kan kun hentes på matematikrevy.dk.' }
    : await siteReadResource(resource);
  if (read.ok) {
    onLoaded(read.data);
    if (mount.isConnected) rebuild();
    return;
  }
  text.textContent = read.message || 'Kunne ikke hentes.';
  if (siteIsFileProtocol()) return;
  const retry = el('button', 'btn-small', 'Prøv igen');
  retry.type = 'button';
  retry.addEventListener('click', () => koordLoadDocInto(mount, resource, onLoaded, rebuild));
  mount.appendChild(retry);
}

// ── Masterplan (a checklist grid replacing an externally-maintained
// spreadsheet of recurring production to-dos, grouped into 5 fixed
// phase-tabs — Blok 4 / August / Blok 1 / Revyen / Efter revyen). Tab
// keys/labels are hardcoded here (mirrors manus.js's own MANUS_MAIN_TABS) —
// only each tab's row content is data (data/masterplan.json). One
// checklist is called a "plan" — one per production year (e.g. "MatRevy
// 2026", "MatRevy 2025", ...); the admin switches which plan is being
// viewed via a small "Viser plan for:" picker (same siteOpenDropdownPicker
// primitive as this file's own Arkiv year picker above), which also offers
// "+ Tilføj" to create a new plan. Always editable: every field writes
// straight into a local draft of the *currently viewed plan only*, and
// koordMpAutosave re-saves the whole plans array with that one entry
// replaced about a second after the last change. ──────
let koordMasterplanDoc = null; // null = not read yet
function getMasterplanPlans() {
  return (koordMasterplanDoc && koordMasterplanDoc.plans) || [];
}
function sortedMasterplanPlans() {
  return getMasterplanPlans().slice().sort((a, b) => b.year - a.year || b.label.localeCompare(a.label, 'da'));
}

const KOORD_MP_TABS = [
  { key: 'blok4', label: 'Blok 4' },
  { key: 'august', label: 'August' },
  { key: 'blok1', label: 'Blok 1' },
  { key: 'revyen', label: 'Revyen' },
  { key: 'efterrevyen', label: 'Efter revyen' },
];

// Cycles unset -> mangler -> igang -> faerdig -> unset on click (red/yellow/
// green, matching the source spreadsheet's own Status column fills).
const KOORD_MP_STATUSES = [
  { value: '', label: '-' },
  { value: 'mangler', label: 'Mangler' },
  { value: 'igang', label: 'I gang' },
  { value: 'faerdig', label: 'Færdig' },
];

const KOORD_MP_TAB_KEY = 'matrevy-koord-mp-tab';
const koordMpStoredTab = localStorage.getItem(KOORD_MP_TAB_KEY);
let koordMpActiveTab = KOORD_MP_TABS.some((t) => t.key === koordMpStoredTab) ? koordMpStoredTab : KOORD_MP_TABS[0].key;

// Which plan is currently being viewed/edited — persisted in localStorage
// like budget.js's own budgetViewId, but with no "active" concept
// alongside it (unlike Budget, Masterplan has no revyst-facing submission
// flow that needs a single designated target — every plan is just an
// admin-viewed document).
const KOORD_MP_VIEW_KEY = 'matrevy-koord-mp-view';
let masterplanViewId = localStorage.getItem(KOORD_MP_VIEW_KEY);

// Resolves masterplanViewId against the real plan list — falls back to the
// newest plan (by year) if the stored id is missing/stale (a plan deleted
// elsewhere, or the very first load).
function resolveMasterplanViewId() {
  const plans = getMasterplanPlans();
  if (plans.some((p) => p.id === masterplanViewId)) return masterplanViewId;
  const newest = sortedMasterplanPlans()[0];
  return newest ? newest.id : null;
}

function getCurrentMasterplan() {
  const id = resolveMasterplanViewId();
  return getMasterplanPlans().find((p) => p.id === id) || null;
}

// Built once (a clone of getCurrentMasterplan(), i.e. just the single
// currently-viewed plan — not the whole multi-plan document) the first
// time the card renders after a fresh load/switch, and kept across
// auto-saves (rebuilding it would re-render under the caret).
// masterplanLastSavedSnapshot is the serialized draft as last sent to the
// server, compared against to tell whether anything is still unsaved.
let masterplanDraft = null;
let masterplanLastSavedSnapshot = '';
// The viewed plan as this tab last knew it on the server — the merge base
// (see "Merge on save").
let masterplanBase = null;
let koordMpDragItem = null;

function koordMpNewId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function koordMpEnsureDraft() {
  if (masterplanDraft) return;
  const plan = getCurrentMasterplan();
  masterplanDraft = plan ? koordMpPlanShape(structuredClone(plan)) : null;
  masterplanLastSavedSnapshot = JSON.stringify(masterplanDraft);
  masterplanBase = plan ? structuredClone(masterplanDraft) : null;
}

// A plan in save shape, keys in a fixed order (the dirty check compares
// serialized drafts).
function koordMpPlanShape(plan) {
  const out = { id: plan.id, year: plan.year, label: plan.label, tabs: {} };
  KOORD_MP_TABS.forEach((tab) => { out.tabs[tab.key] = (plan.tabs && plan.tabs[tab.key]) || []; });
  return out;
}

function koordMpMergePlan(base, mine, theirs, ctx) {
  const b = base || { tabs: {} };
  const merged = {
    id: mine.id,
    year: koordMergeValue(b.year, mine.year, theirs.year, ctx),
    label: koordMergeValue(b.label, mine.label, theirs.label, ctx),
    tabs: {},
  };
  KOORD_MP_TABS.forEach((tab) => {
    merged.tabs[tab.key] = koordMergeList(b.tabs[tab.key], mine.tabs[tab.key], (theirs.tabs || {})[tab.key], ctx);
  });
  return merged;
}

function masterplanIsDirty() {
  return JSON.stringify(masterplanDraft) !== masterplanLastSavedSnapshot;
}

// Splices `item` out of `draft` and reinserts it just before `beforeItem`
// (or at the end if falsy) — duplicated verbatim from budget.js's own
// budgetMoveDraftItem (see that function's own header comment for the other
// existing duplicates of this same helper), per this codebase's
// per-feature duplication convention (koordinator.js doesn't load
// budget.js).
function koordMoveDraftItem(draft, item, beforeItem, rerender) {
  const idx = draft.indexOf(item);
  if (idx === -1) return;
  draft.splice(idx, 1);
  const beforeIdx = beforeItem ? draft.indexOf(beforeItem) : -1;
  if (beforeIdx === -1) draft.push(item);
  else draft.splice(beforeIdx, 0, item);
  rerender();
}

// A native drag lets the browser snapshot the dragged element itself as the
// drag image, which for a Masterplan row (7 columns' worth of text inputs)
// reads as a messy oversized preview rather than a clean one. Routes
// through one shared, off-screen (not display:none — that would keep it
// from being paintable) <div> instead, restyled right before dragstart
// calls setDragImage on it — see forms.js's formsGetDragImageEl for the
// page this pattern originated on. Unlike the single-line ghosts on other
// pages, a task row has no one title field, so the ghost shows up to three
// stacked lines (Emne/To do/Beskrivelse — the row's first three, most
// identifying columns) instead of picking just one.
function koordMpGetDragImageEl() {
  let ghost = document.getElementById('koord-mp-drag-image');
  if (!ghost) {
    ghost = document.createElement('div');
    ghost.id = 'koord-mp-drag-image';
    ghost.className = 'koord-mp-drag-image';
    document.body.appendChild(ghost);
  }
  return ghost;
}

function koordMpDragGhostLines(row) {
  if (row.type === 'group') return [(row.title || '').trim() || 'Gruppe'];
  const lines = [row.emne, row.todo, row.beskrivelse].map((v) => (v || '').trim()).filter(Boolean);
  return lines.length ? lines : ['Opgave'];
}

// Duplicated verbatim from budget.js's own budgetWireDropHighlight.
function koordWireDropHighlight(rowEl, onDrop) {
  let depth = 0;
  rowEl.addEventListener('dragenter', (e) => {
    e.preventDefault();
    depth++;
    rowEl.classList.add('koord-mp-drop-target');
  });
  rowEl.addEventListener('dragover', (e) => { e.preventDefault(); }); // required for 'drop' to fire
  rowEl.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) rowEl.classList.remove('koord-mp-drop-target');
  });
  rowEl.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    rowEl.classList.remove('koord-mp-drop-target');
    onDrop();
  });
}

function koordMpStatusMeta(status) {
  return KOORD_MP_STATUSES.find((s) => s.value === status) || KOORD_MP_STATUSES[0];
}

function koordMpNextStatus(status) {
  const idx = KOORD_MP_STATUSES.findIndex((s) => s.value === status);
  return KOORD_MP_STATUSES[(idx + 1) % KOORD_MP_STATUSES.length].value;
}

// Small styled "Er du sikker?" confirm (mirrors openDeleteArchiveYearConfirm/
// openDeleteMasterplanPlanConfirm's own title+description shape) — `title`
// becomes the modal's real centered heading, `description` (optional) an
// extra centered/muted line below it. Used for every non-empty row removal
// here (group or task) — an empty row (see koordMpRowIsEmpty below) skips
// this entirely and deletes straight away, since there's nothing in it to
// lose.
function koordMpDeleteConfirm(title, description, onConfirm) {
  const { modal, form, actions, close } = siteOpenEditModal(title);
  modal.classList.add('site-confirm-modal');
  if (description) form.appendChild(el('p', 'koord-mp-confirm-text', description));
  const cancelBtn = koordPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);
  const confirmBtn = koordPillBtn('Fjern', 'site-btn-danger');
  confirmBtn.addEventListener('click', () => { close(); onConfirm(); });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

// A row with nothing typed into it yet — removing it loses no real content,
// so the caller skips koordMpDeleteConfirm entirely for these.
function koordMpRowIsEmpty(row) {
  if (row.type === 'group') return !row.title || !row.title.trim();
  return !row.emne?.trim() && !row.todo?.trim() && !row.beskrivelse?.trim()
    && !row.ansvarA?.trim() && !row.ansvarB?.trim() && !row.status;
}

// The phase tabs: the shared second-level tab bar (.site-tabs-sub), which
// scrolls sideways on a phone like every other tab bar.
function renderMpTabBar() {
  const mount = document.getElementById('koord-mp-tab-bar');
  mount.textContent = '';

  const btnBar = el('div', 'site-tabs site-tabs-sub');
  KOORD_MP_TABS.forEach((tab) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'site-tab' + (tab.key === koordMpActiveTab ? ' active' : '');
    btn.textContent = tab.label;
    btn.addEventListener('click', () => {
      koordMpActiveTab = tab.key;
      localStorage.setItem(KOORD_MP_TAB_KEY, koordMpActiveTab);
      renderMpTabBar();
      renderMpGrid();
    });
    btnBar.appendChild(btn);
  });
  mount.appendChild(btnBar);
  siteShowActiveTab(btnBar);
}

// Called after every edit (cheap, also on every keystroke): queues an
// auto-save and repaints the status text — never rebuilds the grid
// (rebuilding on every input would steal focus mid-type).
function koordMpUpdateSaveStatus() {
  if (masterplanDraft && masterplanIsDirty()) koordMpAutosave.schedule();
  koordMpPaintSaveStatus();
}

let koordMpSaveError = null; // message of the last failed save, null when it succeeded

function koordMpPaintSaveStatus() {
  koordPaintAutosaveStatus(document.getElementById('koord-mp-save-status'),
    koordMpAutosave.isBusy(), koordMpSaveError, Boolean(masterplanDraft) && masterplanIsDirty());
}

// Shared by Masterplan and Lokalebooking: "Gemmer…" while a save is
// pending/in flight, the error after a failed one, "Gemt" once everything
// is on the server, and nothing for a draft not yet edited (Lokalebooking's
// pre-filled default rooms).
function koordPaintAutosaveStatus(status, busy, error, dirty) {
  if (!status) return;
  let text = 'Gemmes automatisk · Gemt';
  if (busy) text = 'Gemmer…';
  else if (error !== null) text = error ? `Ikke gemt: ${error}` : 'Ikke gemt';
  else if (dirty) text = 'Gemmes automatisk';
  status.textContent = text;
  status.className = 'site-save-status koord-mp-save-status' + (!busy && error !== null ? ' error' : '');
}

function koordMpCreateField(row, key, className) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'site-inline-field koord-mp-field ' + className;
  input.value = row[key] || '';
  input.addEventListener('input', () => {
    row[key] = input.value;
    koordMpUpdateSaveStatus();
  });
  return input;
}

function koordMpWireRowDrag(rowEl, row, rows) {
  rowEl.draggable = true;
  rowEl.addEventListener('dragstart', (e) => {
    koordMpDragItem = row;
    e.dataTransfer.effectAllowed = 'move';
    const ghost = koordMpGetDragImageEl();
    ghost.replaceChildren(...koordMpDragGhostLines(row).map((line) => el('div', 'koord-mp-drag-image-line', line)));
    e.dataTransfer.setDragImage(ghost, 12, 16);
  });
  rowEl.addEventListener('dragend', () => rowEl.classList.remove('koord-mp-drop-target'));
  koordWireDropHighlight(rowEl, () => {
    if (koordMpDragItem && koordMpDragItem !== row) {
      koordMoveDraftItem(rows, koordMpDragItem, row, renderMpGrid);
      koordMpUpdateSaveStatus();
    }
  });
}

function renderMpGroupRow(row, rows) {
  const rowEl = el('div', 'koord-mp-row koord-mp-row-group');
  koordMpWireRowDrag(rowEl, row, rows);

  rowEl.appendChild(el('span', 'koord-mp-col-handle boss-manage-drag-handle', '⠿'));

  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'site-inline-field koord-mp-field koord-mp-col-group-title';
  titleInput.placeholder = 'Overskrift (kan stå tom)';
  titleInput.value = row.title || '';
  titleInput.addEventListener('input', () => {
    row.title = titleInput.value;
    koordMpUpdateSaveStatus();
  });
  rowEl.appendChild(titleInput);

  const removeBtn = el('button', 'koord-mp-col-remove site-icon-btn site-icon-btn-danger', '✕');
  removeBtn.type = 'button';
  removeBtn.title = 'Fjern sektion';
  removeBtn.addEventListener('click', () => {
    const remove = () => {
      const idx = rows.indexOf(row);
      if (idx !== -1) rows.splice(idx, 1);
      koordMpUpdateSaveStatus();
      renderMpGrid();
    };
    if (koordMpRowIsEmpty(row)) { remove(); return; }
    koordMpDeleteConfirm(
      `Fjern "${row.title}"?`,
      'Opgaverne under den bliver stående.',
      remove
    );
  });
  rowEl.appendChild(removeBtn);

  return rowEl;
}

function renderMpTaskRow(row, rows) {
  const rowEl = el('div', 'koord-mp-row koord-mp-row-task');
  koordMpWireRowDrag(rowEl, row, rows);

  rowEl.appendChild(el('span', 'koord-mp-col-handle boss-manage-drag-handle', '⠿'));
  rowEl.appendChild(koordMpCreateField(row, 'emne', 'koord-mp-col-emne'));
  rowEl.appendChild(koordMpCreateField(row, 'todo', 'koord-mp-col-todo'));
  rowEl.appendChild(koordMpCreateField(row, 'beskrivelse', 'koord-mp-col-besk'));
  rowEl.appendChild(koordMpCreateField(row, 'ansvarA', 'koord-mp-col-ansvar'));
  rowEl.appendChild(koordMpCreateField(row, 'ansvarB', 'koord-mp-col-ansvar'));

  const statusBtn = document.createElement('button');
  statusBtn.type = 'button';
  function paintStatus() {
    const meta = koordMpStatusMeta(row.status);
    statusBtn.textContent = meta.label;
    statusBtn.className = 'koord-mp-col-status koord-mp-status koord-mp-status-' + (row.status || 'none');
  }
  paintStatus();
  statusBtn.title = 'Klik for at skifte status';
  statusBtn.addEventListener('click', () => {
    row.status = koordMpNextStatus(row.status);
    paintStatus();
    koordMpUpdateSaveStatus();
  });
  rowEl.appendChild(statusBtn);

  const removeBtn = el('button', 'koord-mp-col-remove site-icon-btn site-icon-btn-danger', '✕');
  removeBtn.type = 'button';
  removeBtn.title = 'Fjern række';
  removeBtn.addEventListener('click', () => {
    const remove = () => {
      const idx = rows.indexOf(row);
      if (idx !== -1) rows.splice(idx, 1);
      koordMpUpdateSaveStatus();
      renderMpGrid();
    };
    if (koordMpRowIsEmpty(row)) { remove(); return; }
    const title = (row.todo || row.emne) ? `Fjern "${row.todo || row.emne}"?` : 'Fjern denne række?';
    koordMpDeleteConfirm(title, row.beskrivelse?.trim() || null, remove);
  });
  rowEl.appendChild(removeBtn);

  return rowEl;
}

// Structural render — rebuilds every row in the active tab. Called on tab
// switch, add/remove/drag, save, and reset; never on a plain keystroke (see
// koordMpCreateField/koordMpUpdateSaveStatus above).
function renderMpGrid() {
  const mount = document.getElementById('koord-mp-grid');
  mount.textContent = '';
  const rows = masterplanDraft.tabs[koordMpActiveTab];

  // Header row — the two Ansvar columns are fixed labels, not per-plan data
  // (see koordMpTabsFromPrevious): "Ansvarlig sidste revy" always shows who
  // held the role last time, "Ansvarlig" who holds it now, so a new plan's
  // "+ Tilføj" can shift last year's Ansvarlig into this column automatically.
  const header = el('div', 'koord-mp-row koord-mp-row-header');
  header.appendChild(el('span', 'koord-mp-col-handle'));
  header.appendChild(el('span', 'koord-mp-col-emne', 'Emne'));
  header.appendChild(el('span', 'koord-mp-col-todo', 'To do'));
  header.appendChild(el('span', 'koord-mp-col-besk', 'Beskrivelse'));
  header.appendChild(el('span', 'koord-mp-col-ansvar', 'Ansvarlig sidste revy'));
  header.appendChild(el('span', 'koord-mp-col-ansvar', 'Ansvarlig'));
  header.appendChild(el('span', 'koord-mp-col-status', 'Status'));
  header.appendChild(el('span', 'koord-mp-col-remove'));
  mount.appendChild(header);
  // The header row follows the page down the grid.
  siteStickyHead(header, mount);

  rows.forEach((row) => {
    mount.appendChild(row.type === 'group' ? renderMpGroupRow(row, rows) : renderMpTaskRow(row, rows));
  });

  // A per-row-only drop target can only ever insert *before* that row —
  // this trailing spacer is the only way to drop a row after the last one,
  // same drop-tail recipe as wiki.js's/manus.js's own reorderable lists.
  const tailRow = el('div', 'koord-mp-drop-tail');
  koordWireDropHighlight(tailRow, () => {
    if (koordMpDragItem) {
      koordMoveDraftItem(rows, koordMpDragItem, null, renderMpGrid);
      koordMpUpdateSaveStatus();
    }
  });
  mount.appendChild(tailRow);
}

// The "+" under the grid: one button for both kinds of row, asking which in
// a small menu. The new row goes last, with the cursor in its first field.
function koordMpOpenAddMenu(anchor) {
  const pop = el('div', 'site-field-pop koord-mp-add-pop');
  const addOption = (label, makeRow) => {
    const btn = el('button', 'site-list-row', label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      close();
      masterplanDraft.tabs[koordMpActiveTab].push(makeRow());
      koordMpUpdateSaveStatus();
      renderMpGrid();
      const added = document.querySelectorAll('#koord-mp-grid .koord-mp-row');
      added[added.length - 1].querySelector('input').focus();
    });
    pop.appendChild(btn);
  };
  addOption('Række', () => ({ id: koordMpNewId('r'), type: 'task', emne: '', todo: '', beskrivelse: '', ansvarA: '', ansvarB: '', status: '' }));
  addOption('Sektion', () => ({ id: koordMpNewId('g'), type: 'group', title: '' }));
  const close = siteOpenFieldPopup(anchor, pop);
}

// Saves the whole plans array with the currently-viewed plan's entry
// replaced — merged against the live file first (see "Merge on save"), so
// an old tab never undoes edits saved elsewhere. The draft is kept as-is
// (no re-render) unless the merge brought in someone else's changes; then
// they're pulled into the draft, keeping any edit made during the save.
async function koordMpSaveNow() {
  if (!masterplanDraft) return { ok: true, message: '' };
  const snapshot = JSON.stringify(masterplanDraft);
  const mine = JSON.parse(snapshot);
  const result = await koordSaveMerged('masterplan', (live, ctx) => {
    const plans = (live && Array.isArray(live.plans)) ? live.plans : [];
    const theirs = plans.find((p) => p.id === mine.id);
    if (!theirs) return 'Planen er slettet af en anden. Genindlæs siden.';
    const merged = koordMpMergePlan(masterplanBase, mine, koordMpPlanShape(theirs), ctx);
    return { plans: plans.map((p) => (p.id === merged.id ? merged : p)) };
  });
  if (!result.ok) return result;
  const plans = result.payload.plans;
  const merged = plans.find((p) => p.id === mine.id);
  koordMasterplanDoc = { plans };
  masterplanBase = structuredClone(merged);
  masterplanLastSavedSnapshot = JSON.stringify(merged);
  if (result.ctx.tookTheirs && masterplanDraft && masterplanDraft.id === mine.id) {
    masterplanDraft = koordMpMergePlan(mine, masterplanDraft, merged, { tookTheirs: false, conflicts: 0 });
    renderMpGrid();
  } else if (!result.ctx.tookTheirs) {
    masterplanLastSavedSnapshot = snapshot;
  }
  koordMergeToast('Masterplanen', result.ctx);
  return result;
}

const koordMpAutosave = siteCreateAutosave({
  save: koordMpSaveNow,
  onStatus(state, message) {
    if (state === 'saved') koordMpSaveError = null;
    else if (state === 'error') koordMpSaveError = message;
    koordMpPaintSaveStatus();
  },
});

// Any other full-array masterplan write (create/delete a plan) and a plan
// switch first wait for pending row edits, so the shadow they build on
// includes them. A failure is shown as a toast and aborts the action.
async function koordMpFlushOrWarn() {
  const result = await koordMpAutosave.flush();
  if (!result.ok && result.message) siteShowToast(`Masterplanen kunne ikke gemmes: ${result.message}`);
  return result.ok;
}

// Full top-level re-render — cheap (everything renders from local state),
// mirrors budget.js's own loadAndRenderAdmin() re-invocation on year
// switch. Used whenever which plan is being viewed changes.
function koordMpRerenderPage() {
  const root = document.getElementById('koordinator-root');
  if (root) renderKoordinator(root);
}

async function koordMpSwitchView(id) {
  if (id === masterplanViewId) return;
  if (!(await koordMpFlushOrWarn())) {
    koordMpRerenderPage(); // put the plan picker back on the unsaved plan
    return;
  }
  masterplanViewId = id;
  if (id) localStorage.setItem(KOORD_MP_VIEW_KEY, id);
  else localStorage.removeItem(KOORD_MP_VIEW_KEY);
  masterplanDraft = null;
  koordMpRerenderPage();
}

// Mirrors archive.js's own folder-slug dedupe loop (see openKoordYearEditor
// above) — reuses slugifyFolderName (already duplicated in this file for
// Arkiv) since a plan id has the exact same shape requirements.
function koordMpSlugifyPlanId(label) {
  const existing = new Set(getMasterplanPlans().map((p) => p.id));
  const base = slugifyFolderName(label) || 'plan';
  let id = base;
  let n = 2;
  while (existing.has(id)) { id = `${base}-${n}`; n++; }
  return id;
}

function koordMpEmptyTabs() {
  const tabs = {};
  KOORD_MP_TABS.forEach((t) => { tabs[t.key] = []; });
  return tabs;
}

// A new plan starts as a copy of the previous one, not blank: every task
// row's "Ansvarlig" name shifts left into "Ansvarlig sidste revy" (this
// year's coordinator becomes next year's point of reference), "Ansvarlig"
// itself is cleared for the incoming coordinator to fill in, and Status
// resets since none of last year's to-dos are done yet in the new cycle.
// Group headings carry over unchanged. Falls back to genuinely empty tabs
// when there's no previous plan to copy (the very first plan ever).
function koordMpTabsFromPrevious(prevPlan) {
  if (!prevPlan) return koordMpEmptyTabs();
  const tabs = structuredClone(prevPlan.tabs || {});
  KOORD_MP_TABS.forEach((tab) => {
    (tabs[tab.key] || []).forEach((row) => {
      if (row.type !== 'task') return;
      row.ansvarA = row.ansvarB || '';
      row.ansvarB = '';
      row.status = '';
    });
  });
  return tabs;
}

// "+ Tilføj" — copies the newest existing plan forward (see
// koordMpTabsFromPrevious), with Navn/Årstal pre-filled as a starting-point
// guess from it (mirrors koordGuessNameFromFolder/koordSuggestNextFolder's
// own guess-but-freely-editable posture for Arkiv's close-year flow) —
// freely editable before saving. Unlike row edits (batched into the draft),
// creating a plan is a structural action that saves immediately, same
// posture as adding an Arkiv year.
function openCreateMasterplanModal() {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Ny plan');
  modal.classList.add('site-modal-sm');

  const prevPlan = sortedMasterplanPlans()[0] || null;

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.placeholder = 'MatRevy 2027';
  nameInput.value = prevPlan ? koordSuggestNextFolder(prevPlan.label) : '';
  const yearInput = document.createElement('input');
  yearInput.type = 'number';
  yearInput.min = '1900';
  yearInput.max = '2100';
  yearInput.value = prevPlan ? String(prevPlan.year + 1) : '';

  let yearTouched = false;
  yearInput.addEventListener('input', () => { yearTouched = true; });
  nameInput.addEventListener('input', () => {
    if (yearTouched) return;
    const m = nameInput.value.match(/\b(19|20)\d{2}\b/);
    if (m) yearInput.value = m[0];
  });

  if (prevPlan) {
    form.appendChild(el('p', 'koord-modal-intro',
      `Kopieres fra "${prevPlan.label}" (Ansvarlig flyttes til Ansvarlig sidste revy)`));
  }
  form.appendChild(siteEditField('Navn', nameInput));
  form.appendChild(siteEditField('Årstal', yearInput));

  const save = koordPillBtn('Gem', 'site-btn-success');
  actions.appendChild(save);

  save.addEventListener('click', async () => {
    error.textContent = '';
    const label = nameInput.value.trim();
    if (!label) { error.textContent = 'Navnet er påkrævet.'; return; }
    const year = parseInt(yearInput.value, 10);
    if (!Number.isInteger(year) || year < 1900 || year > 2100) {
      error.textContent = 'Angiv et gyldigt årstal (1900-2100).';
      return;
    }

    save.disabled = true;
    if (!(await koordMpFlushOrWarn())) { save.disabled = false; return; }
    const id = koordMpSlugifyPlanId(label);
    // Re-read the source plan: it may have auto-saved edits since the modal opened.
    const source = prevPlan ? (getMasterplanPlans().find((p) => p.id === prevPlan.id) || prevPlan) : null;
    const newPlan = { id, year, label, tabs: koordMpTabsFromPrevious(source) };

    const result = await siteSaveListResource('masterplan', 'plans', (live) =>
      (live.some((p) => p.id === id) ? 'Der findes allerede en plan med det navn. Genindlæs siden.' : live.concat([newPlan])));
    if (result.ok) {
      koordMasterplanDoc = { plans: result.list };
      close();
      koordMpSwitchView(id);
    } else {
      save.disabled = false;
      error.textContent = result.message || 'Kunne ikke oprette planen.';
    }
  });

  nameInput.focus();
}

const KOORD_MP_ADD_VALUE = '__add__';

// "Slet" — deletes the plan currently in view. Mirrors
// openDeleteArchiveYearConfirm's own async-aware shape (keeps the modal
// open and shows an error on failure) rather than the quick-fire
// koordMpDeleteConfirm used for row-level draft edits above, since this is
// a real, immediate server delete of a whole plan's content.
function openDeleteMasterplanPlanConfirm(plan) {
  const { modal, form, error, actions, close } = siteOpenEditModal(`Slet "${plan.label}"?`);
  modal.classList.add('site-confirm-modal');
  form.appendChild(el('p', 'koord-mp-confirm-text', 'Planen og alle dens opgaver slettes permanent. Dette kan ikke fortrydes.'));

  const cancelBtn = koordPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);

  const confirmBtn = koordPillBtn('Slet', 'site-btn-danger');
  confirmBtn.addEventListener('click', async () => {
    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    // Let a pending row edit land first, so it can't race this write.
    await koordMpAutosave.flush();
    const result = await siteSaveListResource('masterplan', 'plans', (live) => live.filter((p) => p.id !== plan.id));
    if (result.ok) {
      koordMasterplanDoc = { plans: result.list };
      if (masterplanDraft && masterplanDraft.id === plan.id) masterplanDraft = null;
      close();
      koordMpSwitchView(null);
    } else {
      error.textContent = result.message || 'Kunne ikke slette planen.';
      cancelBtn.disabled = false;
      confirmBtn.disabled = false;
    }
  });

  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
}

function renderMasterplanCard(container) {
  const card = el('section', 'card koord-mp-card');
  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Masterplan'));

  if (!koordMasterplanDoc) {
    card.appendChild(head);
    const mount = el('div');
    card.appendChild(mount);
    container.appendChild(card);
    koordLoadDocInto(mount, 'masterplan',
      (data) => { koordMasterplanDoc = koordMasterplanDoc || data || { plans: [] }; },
      () => { card.remove(); renderMasterplanCard(container); });
    return;
  }

  const plans = getMasterplanPlans();
  if (plans.length === 0) {
    // Brand-new deploy / every plan deleted — nothing to view/edit yet,
    // same "empty" posture as budget.js's own renderYearToolbar when
    // budgetYearsList is empty.
    card.appendChild(head);
    card.appendChild(el('p', null, 'Ingen planer oprettet endnu.'));
    const addBtn = el('button', 'btn-small', '+ Tilføj plan');
    addBtn.type = 'button';
    addBtn.addEventListener('click', openCreateMasterplanModal);
    card.appendChild(addBtn);
    container.appendChild(card);
    return;
  }

  const pickerWrap = el('div', 'koord-mp-plan-picker');
  pickerWrap.appendChild(el('span', 'koord-mp-plan-picker-label', 'Viser plan for:'));
  // Same compact site-field-btn dropdown as Budget's own "Viser budget
  // for:"/Formularer's "Viser for:" (siteCreateDropdownField), not the
  // anchored siteOpenDropdownPicker popup this used before — "+ Tilføj"
  // opens the create modal and reverts the field's own displayed value
  // right back (it never actually becomes the selected plan).
  const planOptions = [{ value: KOORD_MP_ADD_VALUE, label: '+ Tilføj' }]
    .concat(sortedMasterplanPlans().map((p) => ({ value: p.id, label: p.label })));
  const planDd = siteCreateDropdownField(planOptions, resolveMasterplanViewId());
  planDd.classList.add('site-toolbar-control');
  planDd.addEventListener('change', () => {
    const value = planDd.value;
    if (value === KOORD_MP_ADD_VALUE) {
      planDd.value = resolveMasterplanViewId();
      openCreateMasterplanModal();
      return;
    }
    koordMpSwitchView(value);
  });
  pickerWrap.appendChild(planDd);
  head.appendChild(pickerWrap);
  card.appendChild(head);

  const currentPlan = getCurrentMasterplan();
  koordMpEnsureDraft();

  const tabBar = el('nav', 'koord-mp-tab-bar');
  tabBar.id = 'koord-mp-tab-bar';
  card.appendChild(tabBar);

  const gridWrap = el('div', 'koord-mp-grid-wrap');
  const grid = el('div', 'koord-mp-grid');
  grid.id = 'koord-mp-grid';
  gridWrap.appendChild(grid);
  card.appendChild(gridWrap);

  // Outside the grid, which is wider than a phone's screen: inside it, the
  // middle would be out of view.
  const addRow = el('div', 'koord-mp-add-row');
  const addBtn = koordLokAddPlus('Tilføj', () => siteToggleFieldPopup(addBtn, () => koordMpOpenAddMenu(addBtn)));
  addBtn.setAttribute('aria-haspopup', 'true');
  addRow.appendChild(addBtn);
  card.appendChild(addRow);

  const saveBar = el('div', 'koord-mp-save-bar');
  const deleteBtn = el('button', 'site-btn-danger', 'Slet');
  deleteBtn.type = 'button';
  deleteBtn.addEventListener('click', () => openDeleteMasterplanPlanConfirm(currentPlan));
  saveBar.appendChild(deleteBtn);

  const saveGroup = el('div', 'koord-mp-save-group');
  const status = el('span', 'site-save-status koord-mp-save-status');
  status.id = 'koord-mp-save-status';
  saveGroup.appendChild(status);
  saveBar.appendChild(saveGroup);
  card.appendChild(saveBar);

  container.appendChild(card);

  renderMpTabBar();
  renderMpGrid();
  koordMpPaintSaveStatus();
}

// ── Budget section (Arkivering tab: which budget is active, rename it) ──
// koordinator.html doesn't load js/budget.js (wired to budget.html's own
// DOM), so the tiny bits it needs — the authenticated POST helper and the
// active-budget label — are duplicated here, same rationale as every other
// page-scoped duplication in this file (see the file header). Only the
// three budget actions this card actually needs are used:
// budget_read/budget_create_year/budget_set_active_year/budget_rename_year.
let koordBudgetYearsList = []; // [{budgetId, year, label, createdAt}]
let koordBudgetActiveId = null;
let koordBudgetLoading = false;

// Mirrors budget.js's own budgetApi() byte-for-byte (see that file's own
// comment) — a 2xx response with an HTML body (PHP fatal, or a Simply WAF
// challenge page) must never be mistaken for success.
async function koordBudgetApi(action, body) {
  const auth = (typeof getSiteAuth === 'function') ? getSiteAuth() : null;
  const password = auth && auth.password ? auth.password : null;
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
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) {
    const detail = data && typeof data.error === 'string' ? data.error : '';
    return { ok: false, error: detail, message: detail ? `Der opstod en serverfejl. (${detail})` : 'Der opstod en serverfejl. Prøv igen senere.' };
  }
  if (!data || data.ok !== true) {
    const detail = data && typeof data.error === 'string' ? data.error : '';
    return { ok: false, error: detail, message: detail ? `Serverfejl: ${detail}` : 'Uventet svar fra serveren. Prøv igen senere.' };
  }
  return { ok: true, data };
}

function koordBudgetLabel(budgetId) {
  const entry = koordBudgetYearsList.find((y) => y.budgetId === budgetId);
  return entry ? entry.label : String(budgetId);
}

function renderKoordBudgetSection() {
  const container = document.getElementById('koord-budget-body');
  if (!container) return;
  container.textContent = '';

  if (koordBudgetLoading) {
    container.appendChild(el('span', 'koord-status-value', 'Indlæser…'));
    return;
  }

  const label = koordBudgetActiveId != null ? koordBudgetLabel(koordBudgetActiveId) : 'Intet valgt';
  const text = el('span');
  text.appendChild(document.createTextNode('Aktivt budget: '));
  text.appendChild(el('span', 'koord-budget-active-value', label));
  container.appendChild(text);

  const editBtn = el('button', 'btn-small', 'Rediger');
  editBtn.type = 'button';
  editBtn.addEventListener('click', () => openKoordBudgetEditor());
  container.appendChild(editBtn);
}

// Loads years.json's manifest (activeBudgetId + years list) fresh every
// time the Arkivering tab renders — this card only ever shows/edits the
// active budget, so there's no view-state worth caching across visits.
async function koordLoadBudgetYears() {
  koordBudgetLoading = true;
  renderKoordBudgetSection();
  const result = await koordBudgetApi('budget_read', {});
  koordBudgetLoading = false;
  if (result.ok) {
    koordBudgetActiveId = result.data.activeBudgetId;
    koordBudgetYearsList = Array.isArray(result.data.years) ? result.data.years : [];
  }
  renderKoordBudgetSection();
}

// Merges Budget's own former "Omdøb"/"Skift" pair into one flow: pick a
// budget (or "+ Opret nyt" / "Intet valgt") from the same dropdown Budget's
// old "Skift aktivt budget" modal used, optionally fix its label/year in
// the same step, and Gem both renames it (if changed) and makes it the
// active budget (if it wasn't already) — see openSwitchActiveYearModal/
// openRenameYearModal in budget.js for the two flows this replaces.
function openKoordBudgetEditor() {
  const hasYears = koordBudgetYearsList.length > 0;
  const NEW_VALUE = '__new__';
  const NONE_VALUE = '__none__';
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Rediger budgetår');
  modal.classList.add('site-modal-md', 'koord-year-edit-modal');

  const group = el('div', 'koord-year-edit-group');

  let yearSelect = null;
  if (hasYears) {
    const options = [{ value: NEW_VALUE, label: '+ Opret nyt' }]
      .concat(koordBudgetYearsList
        .slice()
        .sort((a, b) => b.year - a.year || String(b.createdAt).localeCompare(String(a.createdAt)))
        .map((y) => ({ value: y.budgetId, label: y.label })))
      .concat([{ value: NONE_VALUE, label: 'Intet valgt' }]);
    const defaultValue = koordBudgetActiveId != null ? koordBudgetActiveId : NONE_VALUE;
    yearSelect = siteCreateDropdownField(options, defaultValue);
    group.appendChild(siteEditField('Aktivt budget', yearSelect));
  }

  const nameYearRow = el('div', 'koord-year-edit-row');
  const labelInput = document.createElement('input');
  labelInput.type = 'text';
  const yearInput = document.createElement('input');
  yearInput.type = 'number';
  yearInput.min = '2000';
  yearInput.max = '2100';
  nameYearRow.appendChild(siteEditField('Label', labelInput));
  nameYearRow.appendChild(siteEditField('Årstal', yearInput));
  group.appendChild(nameYearRow);
  form.appendChild(group);

  function selectedValue() {
    return yearSelect ? yearSelect.value : NEW_VALUE;
  }

  function updateFields() {
    const val = selectedValue();
    if (val === NONE_VALUE) {
      nameYearRow.style.display = 'none';
      confirmBtn.textContent = 'Vælg';
      return;
    }
    nameYearRow.style.display = '';
    if (val === NEW_VALUE) {
      const activeEntry = koordBudgetActiveId != null
        ? koordBudgetYearsList.find((y) => y.budgetId === koordBudgetActiveId) : null;
      const year = activeEntry ? activeEntry.year + 1 : new Date().getFullYear();
      yearInput.value = String(year);
      labelInput.value = `MatRevy ${year}`;
      confirmBtn.textContent = 'Opret';
    } else {
      const entry = koordBudgetYearsList.find((y) => y.budgetId === val);
      yearInput.value = String(entry ? entry.year : '');
      labelInput.value = entry ? entry.label : '';
      confirmBtn.textContent = 'Gem';
    }
  }

  const confirmBtn = koordPillBtn('Gem', 'site-btn-success');
  actions.appendChild(confirmBtn);
  if (yearSelect) yearSelect.addEventListener('change', updateFields);
  updateFields();

  confirmBtn.addEventListener('click', async () => {
    error.textContent = '';
    const val = selectedValue();

    if (val === NONE_VALUE) {
      confirmBtn.disabled = true;
      const result = await koordBudgetApi('budget_set_active_year', { budgetId: null });
      confirmBtn.disabled = false;
      if (!result.ok) { if (result.message) error.textContent = result.message; return; }
      close();
      koordLoadBudgetYears();
      return;
    }

    const year = Number(yearInput.value);
    const label = labelInput.value.trim();
    if (!Number.isInteger(year) || year < 2000 || year > 2100) { error.textContent = 'Angiv et gyldigt årstal.'; return; }
    if (!label) { error.textContent = 'Angiv en label.'; return; }

    if (val === NEW_VALUE) {
      confirmBtn.disabled = true;
      const createResult = await koordBudgetApi('budget_create_year', { year, label });
      if (!createResult.ok) {
        confirmBtn.disabled = false;
        if (createResult.message) error.textContent = createResult.message;
        return;
      }
      const activateResult = await koordBudgetApi('budget_set_active_year', { budgetId: createResult.data.budgetId });
      confirmBtn.disabled = false;
      if (!activateResult.ok) { if (activateResult.message) error.textContent = activateResult.message; return; }
      close();
      koordLoadBudgetYears();
      return;
    }

    // An existing budget was picked: rename it if its label/year changed,
    // then switch active to it if it isn't already.
    const entry = koordBudgetYearsList.find((y) => y.budgetId === val);
    confirmBtn.disabled = true;
    if (entry && (entry.year !== year || entry.label !== label)) {
      const renameResult = await koordBudgetApi('budget_rename_year', { budgetId: val, year, label });
      if (!renameResult.ok) {
        confirmBtn.disabled = false;
        if (renameResult.message) error.textContent = renameResult.message;
        return;
      }
    }
    if (val !== koordBudgetActiveId) {
      const activateResult = await koordBudgetApi('budget_set_active_year', { budgetId: val });
      if (!activateResult.ok) {
        confirmBtn.disabled = false;
        if (activateResult.message) error.textContent = activateResult.message;
        return;
      }
    }
    confirmBtn.disabled = false;
    close();
    koordLoadBudgetYears();
  });
}

// ── Lokaler & Fravær tab ─────────────────────────────────────
// Lokalebooking: rooms × rehearsal days, replacing the yearly
// "Lokalebooking" spreadsheet. Day columns come live from Kalender
// (every `ove`/`forestilling` day in the current rolling half-year, plus
// the day after the last show for cleaning) — never stored. Bookings are
// free text keyed by room id + ISO date (data/lokaler.json, admin
// `lokaler` resource), so rooms carry over between years and moving a
// Kalender event never orphans a cell. Grid + "Øvrige bookinger" are one
// auto-saved draft, like Masterplan. Signed booking forms are PDFs in a
// private server store (lokaler_* actions), uploaded/removed live.
//
// One sheet per revy, picked like Kostumetinder's: the current production's
// sheet is the file's top level (what Øveplan reads); Afslut revyen files
// it under `years.<folder>` (lokaler_archive) and empties the top level
// for the next revy. A filed year stays editable here (admin = above boss,
// who may edit any year on the other per-revy pages). The override shadow
// holds the whole file.
let koordLokalerOverride = siteLoadOverride('lokaler');

function getEffectiveLokalerFile() {
  return koordLokalerOverride || (typeof LOKALER_DATA !== 'undefined' ? LOKALER_DATA : null) || {};
}

// The current production's sheet (the file's top level).
function getEffectiveLokalerDoc() {
  return koordLokNormalizeDoc(getEffectiveLokalerFile());
}

// The filed years' sheets by folder (PHP writes an empty map as []).
function koordLokYears(file) {
  const years = file && file.years;
  return (years && typeof years === 'object' && !Array.isArray(years)) ? years : {};
}

// The sheet behind a key ('' = current), or null for a revy without one.
function koordLokSheetOf(file, key) {
  if (!key) return koordLokNormalizeDoc(file);
  const sheet = koordLokYears(file)[key];
  return sheet ? koordLokNormalizeDoc(sheet) : null;
}

// ── Lokalebooking: revy picker ──
const KOORD_LOK_REVY_KEY = 'matrevy-koord-lok-revy';
let koordLokFolder = null; // the picked revy's folder; null until the tab first renders

// Newest first, like Kostumetinder's picker: every Arkiv year plus the
// current production while it has no Arkiv entry yet.
function koordLokRevyOptions() {
  const options = getEffectiveArchiveYears().filter((y) => y && y.folder)
    .map((y) => ({ value: y.folder, label: y.name || y.folder, year: Number(y.year) || 0 }));
  const current = koordConfig().currentProductionFolder || '';
  if (current && !options.some((o) => o.value === current)) {
    const m = /\d{4}/.exec(current);
    options.push({ value: current, label: current.replace(/_/g, ' '), year: m ? Number(m[0]) : 9999 });
  }
  return options.sort((a, b) => (b.year - a.year) || a.label.localeCompare(b.label, 'da'));
}

function koordLokInitialFolder(options, storageKey = KOORD_LOK_REVY_KEY) {
  let stored = '';
  try { stored = localStorage.getItem(storageKey) || ''; } catch (e) { /* ignore */ }
  if (stored && options.some((o) => o.value === stored)) return stored;
  const current = koordConfig().currentProductionFolder || '';
  if (current) return current;
  return options.length ? options[0].value : '';
}

// Which sheet the picked revy is: '' = the current production's (top
// level), else the folder of a filed year.
function koordLokKey() {
  const current = koordConfig().currentProductionFolder || '';
  return (current && koordLokFolder === current) ? '' : (koordLokFolder || '');
}

function koordLokNormalizeDoc(doc) {
  doc = doc || {};
  return {
    rooms: Array.isArray(doc.rooms) ? doc.rooms : [],
    // PHP's json_encode writes an empty map as [] — treat it as {}.
    bookings: (doc.bookings && !Array.isArray(doc.bookings)) ? doc.bookings : {},
    other: Array.isArray(doc.other) ? doc.other : [],
    // Admin-chosen window for importing days from Kalender; absent = the
    // current rolling half-year (koordLokHalfYearRange).
    ...(koordLokValidRange(doc.range) ? { range: { start: doc.range.start, end: doc.range.end } } : {}),
  };
}

function koordLokValidRange(range) {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  return Boolean(range && iso.test(range.start || '') && iso.test(range.end || '') && range.start <= range.end);
}

// The window the grid's day columns are taken from: the draft's chosen
// range, else the current half-year.
function koordLokRange() {
  return (lokalerDraft && koordLokValidRange(lokalerDraft.range)) ? lokalerDraft.range : koordLokHalfYearRange();
}

// The current production's window, whichever revy Lokalebooking shows:
// Fravær's columns always follow this year's sheet.
function koordLokCurrentRange() {
  if (lokalerDraft && koordLokDraftKey === '') return koordLokRange();
  const doc = getEffectiveLokalerDoc();
  return koordLokValidRange(doc.range) ? doc.range : koordLokHalfYearRange();
}

let lokalerDraft = null;           // the picked revy's sheet; null while it has none
let koordLokDraftKey = '';         // koordLokKey() the draft was made for
let lokalerLastSavedSnapshot = '';
// The sheet as this tab last knew it on the server — the merge base.
let lokalerBase = null;
let koordLokRangeFields = null; // {fromField, toField} of the rendered tab
let koordLokDragItem = null;

// The rooms from the old Lokalebooking spreadsheet — offered (unsaved)
// when nothing has ever been saved, so the first edit stores them.
const KOORD_LOK_DEFAULT_ROOMS = [
  'Store UP1', 'Lille UP1', 'øv-1-0-04', 'øv-1-0-10', 'øv-1-0-14', 'øv-1-0-18',
  'øv-1-0-22', 'øv-1-0-26', 'øv-1-0-30', 'øv-1-0-34', 'øv-3-0-25', 'øv-1-0-17',
  'øv-1-0-37', 'DIKU bib', 'DIKU kantinen (16-20)',
];

function koordLokEnsureDraft() {
  const key = koordLokKey();
  if (lokalerDraft && koordLokDraftKey === key) return;
  koordLokDraftKey = key;
  const sheet = koordLokSheetOf(getEffectiveLokalerFile(), key);
  if (!sheet) {
    lokalerDraft = null;
    lokalerBase = null;
    lokalerLastSavedSnapshot = '';
    return;
  }
  lokalerDraft = structuredClone(sheet);
  lokalerLastSavedSnapshot = JSON.stringify(lokalerDraft);
  lokalerBase = structuredClone(lokalerDraft);
  const neverSaved = !lokalerDraft.rooms.length && !Object.keys(lokalerDraft.bookings).length
    && !lokalerDraft.other.length && !lokalerDraft.range;
  if (neverSaved && key === '') {
    lokalerDraft.rooms = KOORD_LOK_DEFAULT_ROOMS.map((name) => ({ id: koordMpNewId('r'), name }));
  }
}

function lokalerIsDirty() {
  return JSON.stringify(lokalerDraft) !== lokalerLastSavedSnapshot;
}

// Called after every edit: queues an auto-save and repaints the status.
// Never from a plain render — a never-saved sheet's pre-filled default
// rooms are only stored once the admin actually edits something.
function koordLokUpdateSaveStatus() {
  if (lokalerDraft && lokalerIsDirty()) koordLokAutosave.schedule();
  koordLokPaintSaveStatus();
}

let koordLokSaveError = null; // message of the last failed save, null when it succeeded

function koordLokPaintSaveStatus() {
  koordPaintAutosaveStatus(document.getElementById('koord-lok-save-status'),
    koordLokAutosave.isBusy(), koordLokSaveError, Boolean(lokalerDraft) && lokalerIsDirty());
}

// The current rolling half-year: Jan–Jun or Jul–Dec of
// today, so in the autumn it shows that year's revy.
function koordLokHalfYearRange() {
  const today = todayIso();
  const year = today.slice(0, 4);
  return Number(today.slice(5, 7)) <= 6
    ? { start: `${year}-01-01`, end: `${year}-06-30` }
    : { start: `${year}-07-01`, end: `${year}-12-31` };
}

function koordLokCalendarEvents() {
  const override = siteLoadOverride('calendar');
  if (override) return override;
  return (typeof CALENDAR_DATA !== 'undefined' && Array.isArray(CALENDAR_DATA)) ? CALENDAR_DATA : [];
}

function koordLokIso(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function koordLokAddDays(iso, n) {
  const d = parseIsoDate(iso);
  d.setDate(d.getDate() + n);
  return koordLokIso(d);
}

// [{date, titles}] sorted by date — one column per date, however many
// events fall on it. `range` defaults to the shown sheet's window.
function koordLokalerDays(range = koordLokRange()) {
  const byDate = new Map();
  const timesByDate = new Map();
  const addTitle = (date, title) => {
    if (!byDate.has(date)) { byDate.set(date, []); timesByDate.set(date, []); }
    const titles = byDate.get(date);
    if (title && !titles.includes(title)) titles.push(title);
  };
  const addTime = (date, time) => {
    const times = timesByDate.get(date);
    if (time && !times.includes(time)) times.push(time);
  };
  let lastShow = '';
  koordLokCalendarEvents().forEach((ev) => {
    if (!ev || (ev.category !== 'ove' && ev.category !== 'forestilling') || !ev.date) return;
    const end = (ev.endDate && ev.endDate >= ev.date) ? ev.endDate : ev.date;
    let date = ev.date;
    for (let i = 0; i < 62 && date <= end; i++, date = koordLokAddDays(date, 1)) {
      if (date < range.start || date > range.end) continue;
      addTitle(date, (ev.title || '').trim());
      if (ev.start) addTime(date, ev.end ? `${ev.start} - ${ev.end}` : ev.start);
      if (ev.category === 'forestilling' && date > lastShow) lastShow = date;
    }
  });
  if (lastShow) addTitle(koordLokAddDays(lastShow, 1), 'Rengøring');
  return Array.from(byDate.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, titles]) => ({ date, titles, times: timesByDate.get(date) }));
}

function koordLokRoomHasContent(room) {
  const cells = lokalerDraft.bookings[room.id];
  return Boolean((room.name || '').trim()) || Boolean(cells && Object.keys(cells).length);
}

function koordLokWireDrag(rowEl, item, list, label, rerender) {
  rowEl.draggable = true;
  rowEl.addEventListener('dragstart', (e) => {
    koordLokDragItem = item;
    e.dataTransfer.effectAllowed = 'move';
    const ghost = koordMpGetDragImageEl();
    ghost.replaceChildren(el('div', 'koord-mp-drag-image-line', label() || 'Række'));
    e.dataTransfer.setDragImage(ghost, 12, 16);
  });
  rowEl.addEventListener('dragend', () => { koordLokDragItem = null; });
  koordWireDropHighlight(rowEl, () => {
    if (koordLokDragItem && koordLokDragItem !== item && list.includes(koordLokDragItem)) {
      koordMoveDraftItem(list, koordLokDragItem, item, rerender);
      koordLokUpdateSaveStatus();
    }
  });
}

function koordLokTextInput(value, className, onInput) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'site-inline-field koord-mp-field ' + className;
  input.value = value || '';
  input.addEventListener('input', () => {
    onInput(input.value);
    koordLokUpdateSaveStatus();
  });
  return input;
}

function koordLokAddPlus(title, onClick) {
  const btn = el('button', 'site-icon-btn site-add-plus', '+');
  btn.type = 'button';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.addEventListener('click', onClick);
  return btn;
}

function koordLokRemoveBtn(title, onClick) {
  const btn = el('button', 'site-icon-btn site-icon-btn-danger', '✕');
  btn.type = 'button';
  btn.title = title;
  btn.addEventListener('click', onClick);
  return btn;
}

// Shift+arrow keys move between the grid's fields like a spreadsheet (the
// room-name column included), selecting the target's text. Plain arrows
// keep their normal in-field behaviour.
function koordLokWireGridKeys(table) {
  const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
  table.addEventListener('keydown', (e) => {
    const move = moves[e.key];
    if (!move || !e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    const td = e.target.closest('td');
    const tr = td && td.parentElement;
    if (!tr || !tr.classList.contains('koord-lok-tr')) return;
    const rows = Array.from(table.querySelectorAll('tbody tr.koord-lok-tr:not(.koord-lok-drop-tail)'));
    const fieldsOf = (row) => Array.from(row.querySelectorAll('input.koord-mp-field'));
    const rowIdx = rows.indexOf(tr);
    const colIdx = fieldsOf(tr).indexOf(e.target);
    if (rowIdx === -1 || colIdx === -1) return;
    e.preventDefault();
    const targetRow = rows[rowIdx + move[0]];
    const target = targetRow && fieldsOf(targetRow)[colIdx + move[1]];
    if (!target) return;
    target.focus();
    target.select();
  });
}

// Structural render of the booking grid — on add/remove/drag/save, never on
// a keystroke (that would steal focus).
function renderLokGrid() {
  const mount = document.getElementById('koord-lok-grid');
  if (!mount || !lokalerDraft) return;
  mount.textContent = '';
  const days = koordLokalerDays();
  const rooms = lokalerDraft.rooms;

  if (!days.length) {
    mount.appendChild(el('p', 'koord-lok-empty', 'Ingen øvedage i kalenderen i den valgte periode.'));
  }

  const wrap = el('div', 'koord-lok-table-wrap');
  const table = el('table', 'koord-lok-table site-sheet site-sheet-lines');
  const thead = el('thead');
  const headRow = el('tr');
  headRow.appendChild(el('th', 'koord-lok-th-room', 'Lokale'));
  days.forEach((day) => {
    const d = parseIsoDate(day.date);
    const th = el('th', 'koord-lok-th-day');
    // Event title(s) above the date — one line each, ellipsized (the
    // tooltip has them all); th's vertical-align: bottom keeps every date
    // on one line however many titles sit above it.
    if (day.titles.length) {
      day.titles.forEach((t) => th.appendChild(el('div', 'koord-lok-th-title', t)));
      th.title = day.titles.join(' · ');
    }
    th.appendChild(el('div', 'koord-lok-th-date',
      `${DA_WEEKDAYS_SHORT[(d.getDay() + 6) % 7]} ${d.getDate()}/${d.getMonth() + 1}`));
    headRow.appendChild(th);
  });
  headRow.appendChild(el('th', 'koord-lok-th-remove'));
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = el('tbody');
  rooms.forEach((room) => {
    const tr = el('tr', 'koord-lok-tr');
    koordLokWireDrag(tr, room, rooms, () => (room.name || '').trim(), renderLokGrid);

    const nameTd = el('td', 'koord-lok-td-room');
    const nameWrap = el('div', 'koord-lok-room-wrap');
    nameWrap.appendChild(el('span', 'boss-manage-drag-handle', '⠿'));
    const nameInput = koordLokTextInput(room.name, 'koord-lok-room-input', (v) => { room.name = v; });
    nameInput.placeholder = 'Lokale';
    nameInput.title = room.name || '';
    nameWrap.appendChild(nameInput);
    nameTd.appendChild(nameWrap);
    tr.appendChild(nameTd);

    days.forEach((day) => {
      const td = el('td', 'koord-lok-td-cell');
      const cells = lokalerDraft.bookings[room.id] || {};
      const input = koordLokTextInput(cells[day.date], 'koord-lok-cell-input', (v) => {
        const map = lokalerDraft.bookings[room.id] || (lokalerDraft.bookings[room.id] = {});
        if (v.trim()) map[day.date] = v;
        else delete map[day.date];
        if (!Object.keys(map).length) delete lokalerDraft.bookings[room.id];
        input.title = v;
      });
      input.title = cells[day.date] || '';
      input.setAttribute('aria-label', `${room.name || 'Lokale'} ${day.date}`);
      td.appendChild(input);
      tr.appendChild(td);
    });

    const removeTd = el('td', 'koord-lok-td-remove');
    removeTd.appendChild(koordLokRemoveBtn('Fjern lokale', () => {
      const remove = () => {
        const idx = rooms.indexOf(room);
        if (idx !== -1) rooms.splice(idx, 1);
        delete lokalerDraft.bookings[room.id];
        koordLokUpdateSaveStatus();
        renderLokGrid();
      };
      if (!koordLokRoomHasContent(room)) { remove(); return; }
      koordMpDeleteConfirm(
        room.name ? `Fjern "${room.name}"?` : 'Fjern dette lokale?',
        'Lokalets bookinger fjernes også.',
        remove
      );
    }));
    tr.appendChild(removeTd);
    tbody.appendChild(tr);
  });

  // Drop-tail row: the only way to drop a room after the last one.
  const tailTr = el('tr', 'koord-lok-tr koord-lok-drop-tail');
  const tailTd = el('td');
  tailTd.colSpan = days.length + 2;
  tailTr.appendChild(tailTd);
  koordWireDropHighlight(tailTr, () => {
    if (koordLokDragItem && rooms.includes(koordLokDragItem)) {
      koordMoveDraftItem(rooms, koordLokDragItem, null, renderLokGrid);
      koordLokUpdateSaveStatus();
    }
  });
  tbody.appendChild(tailTr);
  table.appendChild(tbody);
  koordLokWireGridKeys(table);
  wrap.appendChild(table);
  mount.appendChild(wrap);
  // The header row follows the page down the sheet.
  siteStickyHead(table.tHead);

  const addRow = el('div', 'koord-lok-add-row');
  addRow.appendChild(koordLokAddPlus('Tilføj lokale', () => {
    rooms.push({ id: koordMpNewId('r'), name: '' });
    koordLokUpdateSaveStatus();
    renderLokGrid();
    const inputs = mount.querySelectorAll('.koord-lok-room-input');
    if (inputs.length) inputs[inputs.length - 1].focus();
  }));
  mount.appendChild(addRow);
}

function renderLokOther() {
  const mount = document.getElementById('koord-lok-other');
  if (!mount || !lokalerDraft) return;
  mount.textContent = '';
  const rows = lokalerDraft.other;

  const header = el('div', 'koord-mp-row koord-mp-row-header');
  header.appendChild(el('span', 'koord-mp-col-handle'));
  header.appendChild(el('span', 'koord-lok-col-event', 'Begivenhed'));
  header.appendChild(el('span', 'koord-lok-col-booking', 'Lokale og tid'));
  header.appendChild(el('span', 'koord-mp-col-remove'));
  mount.appendChild(header);

  rows.forEach((row) => {
    const rowEl = el('div', 'koord-mp-row');
    koordLokWireDrag(rowEl, row, rows, () => (row.event || '').trim(), renderLokOther);
    rowEl.appendChild(el('span', 'koord-mp-col-handle boss-manage-drag-handle', '⠿'));
    const eventInput = koordLokTextInput(row.event, 'koord-lok-col-event', (v) => { row.event = v; });
    eventInput.placeholder = 'Fx Infomøde d. 19/9';
    rowEl.appendChild(eventInput);
    const bookingInput = koordLokTextInput(row.booking, 'koord-lok-col-booking', (v) => { row.booking = v; });
    bookingInput.placeholder = 'Fx A107 17-22';
    rowEl.appendChild(bookingInput);
    const removeWrap = el('span', 'koord-mp-col-remove');
    removeWrap.appendChild(koordLokRemoveBtn('Fjern booking', () => {
      const remove = () => {
        const idx = rows.indexOf(row);
        if (idx !== -1) rows.splice(idx, 1);
        koordLokUpdateSaveStatus();
        renderLokOther();
      };
      if (!(row.event || '').trim() && !(row.booking || '').trim()) { remove(); return; }
      koordMpDeleteConfirm(row.event ? `Fjern "${row.event}"?` : 'Fjern denne booking?', null, remove);
    }));
    rowEl.appendChild(removeWrap);
    mount.appendChild(rowEl);
  });

  const tail = el('div', 'koord-mp-drop-tail');
  koordWireDropHighlight(tail, () => {
    if (koordLokDragItem && rows.includes(koordLokDragItem)) {
      koordMoveDraftItem(rows, koordLokDragItem, null, renderLokOther);
      koordLokUpdateSaveStatus();
    }
  });
  mount.appendChild(tail);

  const addRow = el('div', 'koord-lok-add-row');
  addRow.appendChild(koordLokAddPlus('Tilføj booking', () => {
    rows.push({ id: koordMpNewId('o'), event: '', booking: '' });
    koordLokUpdateSaveStatus();
    renderLokOther();
    const inputs = mount.querySelectorAll('.koord-lok-col-event');
    if (inputs.length) inputs[inputs.length - 1].focus();
  }));
  mount.appendChild(addRow);
}

// One room's booked cells, merged per date ('' = empty, dropped).
function koordLokMergeBookings(b, m, t, ctx) {
  const out = {};
  const roomIds = new Set([...Object.keys(m), ...Object.keys(t)]);
  for (const roomId of roomIds) {
    const bb = b[roomId] || {};
    const mm = m[roomId] || {};
    const tt = t[roomId] || {};
    const cells = {};
    for (const date of new Set([...Object.keys(mm), ...Object.keys(tt)])) {
      const v = koordMergeValue(bb[date] || '', mm[date] || '', tt[date] || '', ctx);
      if (v) cells[date] = v;
    }
    if (Object.keys(cells).length) out[roomId] = cells;
  }
  return out;
}

function koordLokMergeDoc(base, mine, theirs, ctx) {
  const b = base || koordLokNormalizeDoc({});
  const range = koordMergeValue(b.range, mine.range, theirs.range, ctx);
  return {
    rooms: koordMergeList(b.rooms, mine.rooms, theirs.rooms, ctx),
    bookings: koordLokMergeBookings(b.bookings, mine.bookings, theirs.bookings, ctx),
    other: koordMergeList(b.other, mine.other, theirs.other, ctx),
    ...(range ? { range } : {}),
  };
}

// Saves the draft merged against the live file (see "Merge on save"); the
// draft is kept (no re-render) unless someone else's changes came in.
async function koordLokSaveNow() {
  if (!lokalerDraft) return { ok: true, message: '' };
  const key = koordLokDraftKey;
  const snapshot = JSON.stringify(lokalerDraft);
  const mine = JSON.parse(snapshot);
  let liveFile = null;
  const result = await koordSaveMerged('lokaler', (live, ctx) => {
    liveFile = live || {};
    const theirs = koordLokSheetOf(liveFile, key);
    if (!theirs) return 'Revyens lokalebooking findes ikke længere. Genindlæs siden.';
    const merged = koordLokMergeDoc(lokalerBase, mine, theirs, ctx);
    return key ? { ...merged, folder: key } : merged;
  });
  if (!result.ok) return result;
  const merged = { ...result.payload };
  delete merged.folder;
  // The whole file as it now is on the server: the live read with this
  // sheet replaced.
  const file = structuredClone(liveFile);
  if (key) {
    file.years = { ...koordLokYears(file), [key]: merged };
  } else {
    Object.assign(file, merged);
    if (!merged.range) delete file.range;
  }
  koordLokalerOverride = file;
  siteSaveOverride('lokaler', file);
  // Switched to another revy while this saved: that draft isn't ours.
  if (key !== koordLokDraftKey) return result;
  lokalerBase = structuredClone(merged);
  if (result.ctx.tookTheirs && lokalerDraft) {
    lokalerDraft = koordLokMergeDoc(mine, lokalerDraft, merged, { tookTheirs: false, conflicts: 0 });
    lokalerLastSavedSnapshot = JSON.stringify(merged);
    if (koordLokRangeFields) {
      const range = koordLokRange();
      koordLokRangeFields.fromField.value = range.start;
      koordLokRangeFields.toField.value = range.end;
    }
    renderLokGrid();
    renderLokOther();
    renderFraGrid();
  } else {
    lokalerLastSavedSnapshot = snapshot;
  }
  koordMergeToast('Lokalebookingen', result.ctx);
  return result;
}

const koordLokAutosave = siteCreateAutosave({
  save: koordLokSaveNow,
  onStatus(state, message) {
    if (state === 'saved') koordLokSaveError = null;
    else if (state === 'error') koordLokSaveError = message;
    koordLokPaintSaveStatus();
  },
});

// ── Signed booking forms (private PDF store) ──
const KOORD_LOK_COLLAPSED_KEY = 'matrevy-koord-lok-collapsed';
const KOORD_LOK_MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // mirrors lokaler_max_upload_bytes()
let koordLokFiles = null; // null = not loaded yet
let koordLokFilesMessage = '';
let koordLokUploading = false;

function koordLokIcon(viewBox, size, strokeWidth, paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', strokeWidth);
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  paths.forEach((d) => {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  });
  return svg;
}

function koordLokIconBtn(title, icon) {
  const btn = el('button', 'site-icon-btn');
  btn.type = 'button';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.appendChild(icon);
  return btn;
}

function koordLokFileDisplayName(file) {
  return (file.name || '').replace(/\.pdf$/i, '');
}

async function koordLokLoadFiles() {
  if (location.protocol === 'file:') {
    koordLokFiles = [];
    koordLokFilesMessage = 'Kun tilgængelig online.';
    renderLokFiles();
    return;
  }
  // koordBudgetApi is a generic authenticated POST helper despite its name.
  const result = await koordBudgetApi('lokaler_files_read', {});
  koordLokFiles = result.ok ? (result.data.files || []) : [];
  koordLokFilesMessage = result.ok ? '' : (result.message || 'Kunne ikke hente blanketterne.');
  renderLokFiles();
}

// Streams one stored PDF with the password (never at a public URL).
async function koordLokFetchFile(file) {
  const auth = (typeof getSiteAuth === 'function') ? getSiteAuth() : null;
  const password = auth && auth.password ? auth.password : null;
  if (!password) return { ok: false, message: '' };
  let res;
  try {
    res = await fetch(SITE_API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'lokaler_file', password, fileId: file.id }),
    });
  } catch (e) {
    return { ok: false, message: 'Kunne ikke oprette forbindelse til serveren. Tjek din internetforbindelse.' };
  }
  const type = res.headers.get('Content-Type') || '';
  if (!res.ok || type.includes('json') || type.includes('html')) {
    return { ok: false, message: 'Kunne ikke hente filen.' };
  }
  const blob = await res.blob();
  return { ok: true, blob: new Blob([blob], { type: 'application/pdf' }) };
}

function koordLokSaveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10 * 1000);
}

// The window is opened synchronously (inside the click) so popup blockers
// allow it, then pointed at the blob once it has arrived; on iOS the file
// opens in this tab instead (see siteIsIos) — as bandOpenFile.
async function koordLokOpenFile(file) {
  const sameTab = siteIsIos();
  const win = sameTab ? null : window.open('', '_blank');
  const result = await koordLokFetchFile(file);
  if (!result.ok) {
    if (win) win.close();
    if (result.message) siteShowToast(result.message);
    return;
  }
  const url = URL.createObjectURL(result.blob);
  if (sameTab) { window.location.href = url; return; }
  if (win) win.location.replace(url);
  else koordLokSaveBlob(result.blob, file.name);
  setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
}

async function koordLokDownloadFile(file, btn) {
  btn.disabled = true;
  const result = await koordLokFetchFile(file);
  btn.disabled = false;
  if (!result.ok) { if (result.message) siteShowToast(result.message); return; }
  koordLokSaveBlob(result.blob, file.name);
}

function koordLokReadAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

// One file at a time; wrong type/too large is skipped with a toast.
async function koordLokUploadFiles(fileList) {
  if (koordLokUploading) { siteShowToast('Vent til den igangværende upload er færdig.'); return; }
  const files = Array.from(fileList || []);
  const ok = files.filter((f) => /\.pdf$/i.test(f.name) && f.size <= KOORD_LOK_MAX_UPLOAD_BYTES);
  if (ok.length < files.length) siteShowToast('Kun PDF-filer på højst 15 MB kan uploades.');
  if (!ok.length) return;
  koordLokUploading = true;
  renderLokFiles();
  for (const file of ok) {
    let contentBase64;
    try { contentBase64 = await koordLokReadAsBase64(file); } catch (e) { siteShowToast(`Kunne ikke læse ${file.name}.`); continue; }
    const result = await koordBudgetApi('lokaler_upload_file', { name: file.name, contentBase64 });
    if (!result.ok) {
      if (result.message) siteShowToast(result.message);
      break;
    }
    koordLokFiles = result.data.files || [];
    koordLokFilesMessage = '';
    renderLokFiles();
  }
  koordLokUploading = false;
  renderLokFiles();
}

function openKoordLokRenameModal(file) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Omdøb fil');
  modal.classList.add('site-confirm-modal');
  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 120;
  input.value = koordLokFileDisplayName(file);
  form.appendChild(siteEditField('Navn', input));

  const cancelBtn = koordPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);
  const saveBtn = koordPillBtn('Gem', 'site-btn-success');
  async function submit() {
    const name = input.value.trim();
    if (!name) { error.textContent = 'Giv filen et navn.'; input.focus(); return; }
    if (name === koordLokFileDisplayName(file)) { close(); return; }
    saveBtn.disabled = true;
    error.textContent = '';
    const result = await koordBudgetApi('lokaler_rename_file', { fileId: file.id, name });
    saveBtn.disabled = false;
    if (!result.ok) { if (result.message) error.textContent = result.message; return; }
    koordLokFiles = result.data.files || [];
    renderLokFiles();
    close();
  }
  saveBtn.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    submit();
  });
  actions.appendChild(cancelBtn);
  actions.appendChild(saveBtn);
  input.focus();
  input.select();
}

function renderLokFiles() {
  const mount = document.getElementById('koord-lok-files');
  if (!mount) return;
  mount.textContent = '';

  if (koordLokFiles === null) {
    mount.appendChild(el('p', 'koord-lok-empty', 'Henter...'));
    return;
  }
  if (koordLokFilesMessage) {
    mount.appendChild(el('p', 'koord-lok-empty', koordLokFilesMessage));
    if (location.protocol === 'file:') return;
  } else if (!koordLokFiles.length) {
    mount.appendChild(el('p', 'koord-lok-empty', 'Ingen blanketter uploadet endnu.'));
  }

  const list = el('ul', 'koord-lok-file-list');
  koordLokFiles.forEach((file) => {
    const li = el('li', 'koord-lok-file-row');
    const nameBtn = el('button', 'koord-lok-file-name', koordLokFileDisplayName(file));
    nameBtn.type = 'button';
    nameBtn.title = 'Åbn PDF';
    nameBtn.addEventListener('click', () => koordLokOpenFile(file));
    li.appendChild(nameBtn);

    const dl = koordLokIconBtn('Download', koordLokIcon('0 0 24 24', '16', '2', ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14']));
    dl.addEventListener('click', () => koordLokDownloadFile(file, dl));
    li.appendChild(dl);

    const rename = koordLokIconBtn('Omdøb', koordLokIcon('0 0 16 16', '15', '1.3', ['M10.5 2.5l3 3-8 8-3.4 0.9 0.9-3.4z', 'M9 4l3 3']));
    rename.addEventListener('click', () => openKoordLokRenameModal(file));
    li.appendChild(rename);

    li.appendChild(koordLokRemoveBtn('Slet fil', () => {
      koordMpDeleteConfirm(`Slet "${koordLokFileDisplayName(file)}"?`, 'Filen slettes permanent.', async () => {
        const result = await koordBudgetApi('lokaler_delete_file', { fileId: file.id });
        if (!result.ok) { if (result.message) siteShowToast(result.message); return; }
        koordLokFiles = result.data.files || [];
        renderLokFiles();
      });
    }));
    list.appendChild(li);
  });
  mount.appendChild(list);

  const bar = el('div', 'koord-lok-upload-bar');
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = '.pdf,application/pdf';
  picker.multiple = true;
  picker.hidden = true;
  picker.addEventListener('change', () => {
    const files = picker.files;
    koordLokUploadFiles(files);
    picker.value = '';
  });
  const uploadBtn = el('button', 'btn-small', koordLokUploading ? 'Uploader...' : 'Upload PDF');
  uploadBtn.type = 'button';
  uploadBtn.disabled = koordLokUploading;
  uploadBtn.addEventListener('click', () => picker.click());
  bar.appendChild(uploadBtn);
  bar.appendChild(picker);
  mount.appendChild(bar);
}

// Dropping PDFs from the desktop anywhere on the files section uploads them.
function koordLokWireFileDrop(zone) {
  let depth = 0;
  const isFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  zone.addEventListener('dragenter', (e) => {
    if (!isFiles(e)) return;
    e.preventDefault();
    depth++;
    zone.classList.add('koord-lok-file-drop');
  });
  zone.addEventListener('dragover', (e) => { if (isFiles(e)) e.preventDefault(); });
  zone.addEventListener('dragleave', (e) => {
    if (!isFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) zone.classList.remove('koord-lok-file-drop');
  });
  zone.addEventListener('drop', (e) => {
    if (!isFiles(e)) return;
    e.preventDefault();
    depth = 0;
    zone.classList.remove('koord-lok-file-drop');
    koordLokUploadFiles(e.dataTransfer.files);
  });
}

// The card's heading as the shared collapse row (siteCollapseHeading):
// the whole head row toggles the body below it, state remembered per
// browser under `storageKey`. Lokalebooking, Fravær. `headExtra` (the
// revy picker) sits to the right of the toggle, outside it.
function koordCollapsibleCard(card, title, storageKey, headExtra = null) {
  const body = el('div', 'koord-lok-body');
  let collapsed = false;
  try { collapsed = localStorage.getItem(storageKey) === '1'; } catch (e) { /* ignore */ }
  const { heading } = siteCollapseHeading('h2', title, {
    open: !collapsed,
    body,
    onToggle: (open) => {
      try { localStorage.setItem(storageKey, open ? '0' : '1'); } catch (e) { /* ignore */ }
    },
  });
  if (headExtra) {
    const head = el('div', 'koord-lok-head');
    head.append(heading, headExtra);
    card.append(head, body);
  } else {
    card.append(heading, body);
  }
  return body;
}

function renderLokalerTab(container) {
  const card = el('section', 'card koord-lok-card');
  container.appendChild(card);
  renderLokCard(card);

  renderFravaerCard(container);
}

// Saves what's pending first, so a switch never drops an edit; a failed
// save keeps the old revy (the picker goes back).
async function koordLokSwitchRevy(folder, card) {
  if (folder === koordLokFolder) return;
  await koordLokAutosave.flush();
  if (koordLokAutosave.hasUnsaved()) {
    siteShowToast('Lokalebookingen kunne ikke gemmes, så der er ikke skiftet revy. Prøv igen.');
    renderLokCard(card);
    return;
  }
  koordLokFolder = folder;
  try { localStorage.setItem(KOORD_LOK_REVY_KEY, folder); } catch (e) { /* ignore */ }
  renderLokCard(card);
}

// The whole Lokalebooking card for the picked revy, rebuilt on a switch.
function renderLokCard(card) {
  card.textContent = '';
  const options = koordLokRevyOptions();
  if (koordLokFolder === null || !options.some((o) => o.value === koordLokFolder)) {
    koordLokFolder = koordLokInitialFolder(options);
  }
  koordLokEnsureDraft();
  koordLokRangeFields = null;

  let picker = null;
  if (options.length) {
    picker = el('div', 'koord-mp-plan-picker');
    picker.appendChild(el('span', 'koord-mp-plan-picker-label', 'Viser for:'));
    const dd = siteCreateDropdownField(options.map(({ value, label }) => ({ value, label })), koordLokFolder);
    dd.classList.add('site-toolbar-control');
    dd.setAttribute('aria-label', 'Revy');
    dd.addEventListener('change', () => koordLokSwitchRevy(dd.value, card));
    picker.appendChild(dd);
  }
  // Everything below the heading lives in `body`, so the heading row can
  // collapse the whole section (remembered per browser).
  const body = koordCollapsibleCard(card, 'Lokalebooking', KOORD_LOK_COLLAPSED_KEY, picker);

  if (!lokalerDraft) {
    body.appendChild(el('p', 'koord-lok-empty', options.length
      ? 'Der er ingen lokalebooking gemt for denne revy.'
      : 'Der er ingen revyer endnu. Start en ny revy under Arkivering.'));
    return;
  }
  // The signed forms only belong to the running revy (Afslut deletes them).
  const isCurrent = koordLokDraftKey === '';

  // Hint text left, the Fra/Til period right, on one row (wraps when narrow).
  const topRow = el('div', 'koord-lok-top');
  topRow.appendChild(el('p', 'koord-lok-hint',
    'Kolonnerne er øvedage og forestillinger fra Kalenderen i den valgte periode, plus dagen efter sidste forestilling til rengøring.'));

  // Fra/Til: which Kalender days become columns. Part of the saved draft;
  // until an admin picks one, the window is the current half-year.
  const rangeRow = el('div', 'koord-lok-range');
  const range = koordLokRange();
  const fromField = siteCreateDateField(range.start, formatDaDateShortCompact);
  const toField = siteCreateDateField(range.end, formatDaDateShortCompact);
  function onRangeChange(changed) {
    let start = fromField.value;
    let end = toField.value;
    if (start > end) {
      // Keep the window valid: the other end follows the one just moved.
      if (changed === fromField) { end = start; toField.value = end; }
      else { start = end; fromField.value = start; }
    }
    lokalerDraft.range = { start, end };
    koordLokUpdateSaveStatus();
    renderLokGrid();
    if (isCurrent) renderFraGrid();
  }
  koordLokRangeFields = { fromField, toField };
  fromField.addEventListener('change', () => onRangeChange(fromField));
  toField.addEventListener('change', () => onRangeChange(toField));
  rangeRow.appendChild(el('span', 'koord-lok-range-label', 'Øvedage fra'));
  rangeRow.appendChild(fromField);
  rangeRow.appendChild(el('span', 'koord-lok-range-label', 'til'));
  rangeRow.appendChild(toField);
  topRow.appendChild(rangeRow);
  body.appendChild(topRow);

  const grid = el('div');
  grid.id = 'koord-lok-grid';
  body.appendChild(grid);

  // Øvrige bookinger | Underskrevne blanketter side by side (stacked on a
  // phone), then the auto-save status bottom-right of the card (grid and
  // Øvrige bookinger; the blanketter save live on their own).
  const columns = el('div', 'koord-lok-columns');

  const otherCol = el('div', 'koord-lok-column');
  otherCol.appendChild(el('h3', 'koord-step-heading', 'Øvrige bookinger'));
  const other = el('div', 'koord-lok-other');
  other.id = 'koord-lok-other';
  otherCol.appendChild(other);
  columns.appendChild(otherCol);

  if (isCurrent) {
    const filesSection = el('div', 'koord-lok-column koord-lok-files-section');
    filesSection.appendChild(el('h3', 'koord-step-heading', 'Underskrevne blanketter'));
    const files = el('div');
    files.id = 'koord-lok-files';
    filesSection.appendChild(files);
    koordLokWireFileDrop(filesSection);
    columns.appendChild(filesSection);
  }
  body.appendChild(columns);

  const saveBar = el('div', 'koord-mp-save-bar koord-lok-save-bar');
  const saveGroup = el('div', 'koord-mp-save-group');
  const status = el('span', 'site-save-status koord-mp-save-status');
  status.id = 'koord-lok-save-status';
  saveGroup.appendChild(status);
  saveBar.appendChild(saveGroup);
  body.appendChild(saveBar);

  renderLokGrid();
  renderLokOther();
  koordLokPaintSaveStatus();
  if (isCurrent) {
    renderLokFiles();
    if (koordLokFiles === null) koordLokLoadFiles();
  }
}

// ── Fravær (people × rehearsal days) ─────────────────────────
// Replaces copying absences from the Fravær form into Øveplan by hand.
// One row per person, one column per Lokalebooking day (koordLokalerDays(),
// so the Fra/Til window is shared), free-text cells ("14:00 - 16:00")
// keyed by row id + ISO date — data/fravaer.json, admin `fravaer`
// resource, also read by Øveplan's Fravær button. Auto-saved draft with
// the same merge on save as Lokalebooking. A connected Formularer form's
// answers are imported server-side, each once (on connect and on every
// submit — fravaer_import_responses()), as ordinary rows: editing or
// deleting one sticks. `connection` is server-owned and never in the draft.
const KOORD_FRA_COLLAPSED_KEY = 'matrevy-koord-fra-collapsed';
let koordFravaerDoc = null;       // {rows, connection}, null = not read yet
let fravaerDraft = null;          // {rows}
let fravaerBase = null;           // the rows as this tab last knew them on the server
let fravaerLastSavedSnapshot = '';
let koordFraConnection = null;
let koordFraSaveError = null;
let koordFraRefreshed = false;    // re-read once per page load, unless the card just read it

function koordFraNormalizeRow(r) {
  const { source, ...row } = r;
  // PHP's json_encode writes an empty map as [] — treat it as {}.
  row.days = (r.days && !Array.isArray(r.days)) ? { ...r.days } : {};
  // An older row's single `source`: its typed name was the row's name.
  if (!Array.isArray(row.sources) && source && typeof source === 'object') {
    row.sources = [{ ...source, name: r.name || '' }];
  }
  if (Array.isArray(row.parts) && row.parts.length === 2) row.parts = row.parts.map(koordFraNormalizeRow);
  else delete row.parts;
  return row;
}

function koordFraNormalizeDoc(doc) {
  doc = doc || {};
  return {
    rows: (Array.isArray(doc.rows) ? doc.rows : []).map(koordFraNormalizeRow),
    connection: (doc.connection && typeof doc.connection === 'object' && !Array.isArray(doc.connection)) ? doc.connection : null,
  };
}

function getEffectiveFravaerDoc() {
  return koordFraNormalizeDoc(koordFravaerDoc);
}

function koordFraEnsureDraft() {
  if (fravaerDraft) return;
  const doc = getEffectiveFravaerDoc();
  koordFraConnection = doc.connection;
  fravaerDraft = { rows: doc.rows };
  fravaerBase = structuredClone(fravaerDraft);
  fravaerLastSavedSnapshot = JSON.stringify(fravaerDraft);
}

function fravaerIsDirty() {
  return JSON.stringify(fravaerDraft) !== fravaerLastSavedSnapshot;
}

function koordFraUpdateSaveStatus() {
  if (fravaerDraft && fravaerIsDirty()) koordFraAutosave.schedule();
  koordFraPaintSaveStatus();
}

function koordFraPaintSaveStatus() {
  koordPaintAutosaveStatus(document.getElementById('koord-fra-save-status'),
    koordFraAutosave.isBusy(), koordFraSaveError, Boolean(fravaerDraft) && fravaerIsDirty());
}

// One row merged field by field, its cells per date.
function koordFraMergeRow(b, m, t, ctx) {
  const { days: bd, ...bRest } = b || {};
  const { days: md, ...mRest } = m;
  const { days: td, ...tRest } = t;
  const out = koordMergeFields(bRest, mRest, tRest, ctx);
  const bDays = bd || {};
  const mDays = md || {};
  const tDays = td || {};
  const days = {};
  for (const date of new Set([...Object.keys(mDays), ...Object.keys(tDays)])) {
    const v = koordMergeValue(bDays[date] || '', mDays[date] || '', tDays[date] || '', ctx);
    if (v) days[date] = v;
  }
  out.days = days;
  // Keep mine's key order, so an unchanged row serializes the same and the
  // draft doesn't look dirty.
  const ordered = {};
  for (const k of [...Object.keys(m), ...Object.keys(out)]) if (k in out) ordered[k] = out[k];
  return ordered;
}

function koordFraMergeDoc(base, mine, theirs, ctx) {
  return { rows: koordMergeList((base || { rows: [] }).rows, mine.rows, theirs.rows, ctx, koordFraMergeRow) };
}

function koordFraSetDoc(rows) {
  koordFravaerDoc = { rows, connection: koordFraConnection };
}

// Takes a live document from the server (a re-read, or a connect's
// result) into the draft, keeping this tab's unsaved edits.
function koordFraTakeLive(doc) {
  const live = koordFraNormalizeDoc(doc);
  const before = JSON.stringify(fravaerDraft);
  const ctx = { tookTheirs: false, conflicts: 0 };
  const merged = koordFraMergeDoc(fravaerBase, fravaerDraft, { rows: live.rows }, ctx);
  // The rendered inputs edit the draft's row objects in place — only swap
  // the draft (and re-render) when something actually came in.
  if (JSON.stringify(merged) !== before) {
    fravaerDraft = merged;
    renderFraGrid();
  }
  fravaerBase = { rows: live.rows };
  fravaerLastSavedSnapshot = JSON.stringify(fravaerBase);
  koordFraConnection = live.connection;
  koordFraSetDoc(live.rows);
  koordFraPaintConnection();
  koordFraUpdateSaveStatus();
}

async function koordFraRefresh() {
  if (koordFraRefreshed || koordFraAutosave.isBusy()) return;
  koordFraRefreshed = true;
  const read = await siteReadResource('fravaer');
  if (!read.ok || !read.data || koordFraAutosave.isBusy()) return;
  koordFraTakeLive(read.data);
}

async function koordFraSaveNow() {
  if (!fravaerDraft) return { ok: true, message: '' };
  const snapshot = JSON.stringify(fravaerDraft);
  const mine = JSON.parse(snapshot);
  let liveConnection = koordFraConnection;
  const result = await koordSaveMerged('fravaer', (data, ctx) => {
    const live = koordFraNormalizeDoc(data);
    liveConnection = live.connection;
    return koordFraMergeDoc(fravaerBase, mine, live, ctx);
  });
  if (!result.ok) return result;
  const merged = result.payload;
  koordFraConnection = liveConnection;
  koordFraSetDoc(merged.rows);
  fravaerBase = structuredClone(merged);
  if (result.ctx.tookTheirs && fravaerDraft) {
    fravaerDraft = koordFraMergeDoc(mine, fravaerDraft, merged, { tookTheirs: false, conflicts: 0 });
    fravaerLastSavedSnapshot = JSON.stringify(merged);
    renderFraGrid();
  } else {
    fravaerLastSavedSnapshot = snapshot;
  }
  koordFraPaintConnection();
  koordMergeToast('Fraværet', result.ctx);
  return result;
}

const koordFraAutosave = siteCreateAutosave({
  save: koordFraSaveNow,
  onStatus(state, message) {
    if (state === 'saved') koordFraSaveError = null;
    else if (state === 'error') koordFraSaveError = message;
    koordFraPaintSaveStatus();
  },
});

// The cast roster Øveplan matches names against (a fresher Manus save
// first, like Øveplan's own loadScenes()).
function koordFraCastNames() {
  const override = siteLoadOverride('manus');
  const cast = (override && Array.isArray(override.cast)) ? override.cast
    : (typeof CAST_DATA !== 'undefined' && Array.isArray(CAST_DATA)) ? CAST_DATA : [];
  return cast.filter((c) => c && c.name && !castIsPlaceholder(c)).map((c) => c.name);
}

// A roster entry like "Skuespiller" or "Danser 2" stands in for a role
// nobody is cast in yet (Manus's Cast list sets `placeholder` explicitly;
// otherwise the built-in list decides). Duplicated verbatim from
// js/manus.js (also in scripts/generate-pdfs.js).
const CAST_PLACEHOLDER_RE = /^(skuespiller|danser|sanger|rapper|revyst|statist|statister|ninja|kor|korsanger|tba|nn|\?+)(\s*\d+)?$/i;
function castIsPlaceholder(entry) {
  if (!entry) return false;
  if (typeof entry.placeholder === 'boolean') return entry.placeholder;
  return CAST_PLACEHOLDER_RE.test(String(entry.name || '').trim());
}

// ── Fravær: form names → cast names ──────────────────────────
// A form answer's typed name ("Carl Jarner") rarely equals the roster's
// ("Carl J"), and Øveplan matches on the row's `name`. Connecting a row
// sets its name to a cast name; `sources[].name` keeps what was typed.
// The matching is duplicated in server/update-data.php (fravaer_*), which
// connects new answers on import.

// "Carl Jarner" → ['carl', 'jarner']: lowercase, common accents dropped
// (æ/ø/å kept), dots/commas as spaces. Port: fravaer_name_tokens().
const KOORD_FRA_ACCENTS = {
  é: 'e', è: 'e', ê: 'e', ë: 'e', á: 'a', à: 'a', â: 'a', ä: 'a',
  í: 'i', ì: 'i', î: 'i', ï: 'i', ó: 'o', ò: 'o', ô: 'o', ö: 'o',
  ú: 'u', ù: 'u', û: 'u', ü: 'u', ñ: 'n', ç: 'c',
};
function koordFraNameTokens(name) {
  return String(name || '').trim().toLowerCase()
    .replace(/[éèêëáàâäíìîïóòôöúùûüñç]/g, (ch) => KOORD_FRA_ACCENTS[ch])
    .replace(/[.,]/g, ' ')
    .split(/\s+/).filter(Boolean);
}

// The cast name a typed name surely belongs to, or null. An exact match
// of first and last name wins; else every cast name with the same first name whose later parts
// fit the typed later parts ("J" = a later word starting with J) is a
// candidate, and only a single candidate counts. Any doubt → null.
// Port: fravaer_match_cast().
function koordFraMatchCast(typed, castNames) {
  const t = koordFraNameTokens(typed);
  if (!t.length) return null;
  // An exact match only settles it with more than a first name typed
  // ("Anna" could still be "Anna B").
  const key = t.join(' ');
  const exact = t.length > 1 && castNames.find((n) => koordFraNameTokens(n).join(' ') === key);
  if (exact) return exact;
  const rest = t.slice(1);
  const candidates = castNames.filter((n) => {
    const c = koordFraNameTokens(n);
    if (!c.length || c[0] !== t[0]) return false;
    if (!rest.length) return true; // only a first name typed: anything fits
    return c.slice(1).every((part) => rest.some((word) =>
      (part.length === 1 ? word[0] === part : word === part)));
  });
  return candidates.length === 1 ? candidates[0] : null;
}

function koordFraNameKey(name) {
  return String(name || '').trim().toLowerCase();
}

// The newest form answer behind a row (response ids start with a hex
// timestamp, so they sort by time); '' for a row typed by hand.
function koordFraLatestResponse(row) {
  return (row.sources || []).reduce((max, s) => (s.responseId > max ? s.responseId : max), '');
}

// The distinct names typed in the form for this row, oldest first.
function koordFraTypedNames(row) {
  const seen = new Set();
  const out = [];
  (row.sources || []).forEach((s) => {
    const name = String(s.name || '').trim();
    if (name && !seen.has(name.toLowerCase())) { seen.add(name.toLowerCase()); out.push(name); }
  });
  return out;
}

// ── Fravær: combining and splitting rows ─────────────────────
// One row per person. Rows that end up with the same name are combined:
// the first one's place and id are kept, sources are joined, and on a day
// both have filled in, the row with the newest form answer wins (a row
// typed by hand counts as oldest). The combined row keeps both rows as
// they were in `parts` ([older, newer] snapshots, which can hold parts of
// their own), so each submission can be taken out again (koordFraExtract). The server's import
// (fravaer_import_responses) builds `parts` the same way.

function koordFraDayLabel(date) {
  const d = parseIsoDate(date);
  return `${DA_WEEKDAYS_SHORT[(d.getDay() + 6) % 7]} ${d.getDate()}/${d.getMonth() + 1}`;
}

// a and b's days combined, plus the days where one value replaces another.
function koordFraCombineDays(a, b) {
  const bNewer = koordFraLatestResponse(b) > koordFraLatestResponse(a);
  const [older, newer] = bNewer ? [a, b] : [b, a];
  const days = { ...older.days, ...newer.days };
  const conflicts = Object.keys(older.days)
    .filter((date) => date in newer.days && older.days[date].trim() !== newer.days[date].trim())
    .sort()
    .map((date) => ({ date, kept: newer.days[date], keptName: newer.name, lost: older.days[date], lostName: older.name }));
  return { days, conflicts };
}

function koordFraCombinePair(a, b, name) {
  const { days } = koordFraCombineDays(a, b);
  const out = { id: a.id, name, days };
  const sources = [...(a.sources || []), ...(b.sources || [])];
  if (sources.length) out.sources = sources.slice(-50);
  out.parts = [structuredClone(a), structuredClone(b)];
  return out;
}

// The rows in `rows` that `row` would be combined with.
function koordFraSameNameRows(rows, row) {
  const key = koordFraNameKey(row.name);
  if (!key) return [];
  return rows.filter((r) => r !== row && koordFraNameKey(r.name) === key);
}

// Asks before combining when days overlap. `groups` = [{name, conflicts}].
function koordFraConfirmCombine(groups, onConfirm, onCancel) {
  const withConflicts = groups.filter((g) => g.conflicts.length);
  if (!withConflicts.length) { onConfirm(); return; }
  const { modal, form, actions, close } = siteOpenEditModal('Læg linjerne sammen?');
  modal.classList.add('koord-fra-combine-modal');
  form.appendChild(el('p', 'koord-mp-confirm-text',
    'Linjerne har skrevet noget på de samme dage. Det nyeste svar bliver stående, og det andet bliver overskrevet. Linjen kan deles op igen bagefter.'));
  withConflicts.forEach((g) => {
    if (withConflicts.length > 1) form.appendChild(el('h3', 'koord-fra-combine-name', g.name));
    const list = el('ul', 'koord-fra-combine-list');
    g.conflicts.forEach((c) => {
      const li = el('li');
      li.appendChild(el('span', 'koord-fra-combine-day', koordFraDayLabel(c.date)));
      li.appendChild(el('span', 'koord-fra-combine-lost', c.lost));
      li.appendChild(el('span', 'koord-fra-combine-arrow', '→'));
      li.appendChild(el('span', 'koord-fra-combine-kept', c.kept));
      li.title = `"${c.lost}" (${c.lostName}) bliver erstattet af "${c.kept}" (${c.keptName})`;
      list.appendChild(li);
    });
    form.appendChild(list);
  });
  let confirmed = false;
  const cancelBtn = koordPillBtn('Annuller');
  cancelBtn.addEventListener('click', close);
  const confirmBtn = koordPillBtn('Læg sammen', 'site-btn-success');
  confirmBtn.addEventListener('click', () => { confirmed = true; close(); onConfirm(); });
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
  // ✕/Escape/backdrop count as Annuller too.
  const observer = new MutationObserver(() => {
    if (modal.isConnected) return;
    observer.disconnect();
    if (!confirmed && onCancel) onCancel();
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

// Combines `row` with the rows of `rows` that have its name (it was
// `oldName` before). Returns {name, conflicts, apply} for
// koordFraConfirmCombine, or null when there is nothing to combine.
function koordFraPlanCombine(rows, row, oldName) {
  const others = koordFraSameNameRows(rows, row);
  if (!others.length) return null;
  const before = { ...structuredClone(row), name: oldName };
  const group = [...others, row].sort((x, y) => rows.indexOf(x) - rows.indexOf(y));
  let acc = null;
  const conflicts = [];
  group.forEach((r) => {
    const snap = r === row ? before : r;
    if (!acc) { acc = structuredClone(snap); return; }
    conflicts.push(...koordFraCombineDays(acc, snap).conflicts);
    acc = koordFraCombinePair(acc, snap, row.name);
  });
  return {
    name: row.name,
    conflicts,
    apply() {
      const idx = rows.indexOf(group[0]);
      group.forEach((r) => { const i = rows.indexOf(r); if (i !== -1) rows.splice(i, 1); });
      rows.splice(Math.min(idx, rows.length), 0, acc);
    },
  };
}

// `row` was renamed from `oldName` (row.name already holds the new one):
// combine it with rows of the same name, asking first when days overlap;
// Annuller puts the old name back.
function koordFraAfterRename(row, oldName) {
  const plan = koordFraPlanCombine(fravaerDraft.rows, row, oldName);
  const done = (toast) => {
    koordFraUpdateSaveStatus();
    renderFraGrid();
    if (toast) siteShowToast(toast);
  };
  if (!plan) { done(); return; }
  koordFraConfirmCombine([plan], () => {
    plan.apply();
    done('Linjerne er lagt sammen');
  }, () => {
    row.name = oldName;
    done();
  });
}

// The rows a combined row was made of, in order (itself when it isn't one).
function koordFraLeaves(row) {
  return row.parts && row.parts.length === 2 ? row.parts.flatMap(koordFraLeaves) : [row];
}

// One leaf as a line in the ▾ menu: the name typed in the form and when it
// was sent (a response id starts with the hex unix time).
function koordFraLeafLabel(leaf) {
  const source = (leaf.sources || [])[0];
  if (!source) return `${(leaf.name || '').trim() || 'Uden navn'} (skrevet i hånden)`;
  const name = String(source.name || leaf.name || '').trim() || 'Uden navn';
  const seconds = parseInt(String(source.responseId).slice(0, 8), 16);
  if (!Number.isFinite(seconds)) return name;
  const d = new Date(seconds * 1000);
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${name} (${d.getDate()}/${d.getMonth() + 1} kl. ${time})`;
}

// The cells of `node` that differ from what combining its parts gave, so
// they survive a rebuild: {date: value | null (removed)}.
function koordFraEdits(node) {
  const combined = koordFraCombineDays(node.parts[0], node.parts[1]).days;
  const edits = {};
  for (const date of new Set([...Object.keys(combined), ...Object.keys(node.days)])) {
    if ((combined[date] || '') !== (node.days[date] || '')) edits[date] = node.days[date] || null;
  }
  return edits;
}

function koordFraApplyEdits(days, edits) {
  const out = { ...days };
  Object.entries(edits).forEach(([date, value]) => {
    if (value) out[date] = value;
    else delete out[date];
  });
  return out;
}

// `node` without `leaf`, rebuilt the way it was combined: what the other
// submissions said, plus every edit made to the combined rows since. Keeps
// node's id and name. null when node is the leaf itself.
function koordFraWithoutLeaf(node, leaf) {
  if (node === leaf) return null;
  if (!node.parts || node.parts.length !== 2) return node;
  const [a, b] = node.parts;
  const ra = koordFraWithoutLeaf(a, leaf);
  const rb = koordFraWithoutLeaf(b, leaf);
  if (ra === a && rb === b) return node;
  const edits = koordFraEdits(node);
  if (!ra || !rb) {
    const rest = ra || rb;
    return { ...rest, id: node.id, name: node.name, days: koordFraApplyEdits(rest.days, edits) };
  }
  const out = { ...node, days: koordFraApplyEdits(koordFraCombineDays(ra, rb).days, edits), parts: [ra, rb] };
  const sources = [...(ra.sources || []), ...(rb.sources || [])];
  if (sources.length) out.sources = sources.slice(-50);
  else delete out.sources;
  return out;
}

// ✕ on a line of the ▾ menu: takes that submission out of the combined row
// as its own row (its days as they were sent), right below it.
function koordFraExtract(row, leaf) {
  const rows = fravaerDraft.rows;
  const idx = rows.indexOf(row);
  if (idx === -1) return;
  const rest = koordFraWithoutLeaf(row, leaf);
  const extracted = structuredClone(leaf);
  if (rows.some((r) => r.id === extracted.id) || extracted.id === rest.id) extracted.id = koordMpNewId('p');
  rows.splice(idx, 1, rest, extracted);
  koordFraUpdateSaveStatus();
  renderFraGrid();
  siteShowToast(`${(extracted.name || '').trim() || 'Linjen'} er taget ud som sin egen linje`);
}

// The ▾ menu beside a form row's name: what was typed in the form, then
// which cast member the row is connected to.
function koordFraOpenLinkMenu(anchor, row) {
  const castNames = koordFraCastNames().slice().sort((a, b) => a.localeCompare(b, 'da'));
  const typed = koordFraTypedNames(row);
  const suggestion = typed.length
    ? (() => {
      const set = new Set(typed.map((n) => koordFraMatchCast(n, castNames)));
      const [m] = set;
      return set.size === 1 ? m : null;
    })()
    : null;
  const current = castNames.find((n) => koordFraNameKey(n) === koordFraNameKey(row.name)) || null;

  const pop = el('div', 'site-field-pop site-dd-pop koord-fra-link-pop');
  let close = null;
  // One line per submission; a combined row's lines can be taken out again.
  // Oldest first; a row typed by hand counts as oldest.
  const fromForm = Boolean((row.sources && row.sources.length) || row.parts);
  const leaves = fromForm ? koordFraLeaves(row)
    .sort((x, y) => koordFraLatestResponse(x).localeCompare(koordFraLatestResponse(y))) : [];
  pop.appendChild(el('div', 'koord-fra-link-heading', leaves.length > 1 ? 'Formularer lagt sammen' : 'Formular'));
  if (!fromForm) pop.appendChild(el('div', 'koord-fra-link-leaf koord-fra-link-none', 'Ingen svar fra formularen'));
  const list = el('div', 'koord-fra-link-leaves');
  leaves.forEach((leaf) => {
    const line = el('div', 'koord-fra-link-leaf');
    const label = el('span', 'koord-fra-link-leaf-name', koordFraLeafLabel(leaf));
    line.appendChild(label);
    if (leaves.length > 1) {
      const out = el('button', 'site-icon-btn site-icon-btn-sm site-icon-btn-danger koord-fra-link-leaf-remove', '✕');
      out.type = 'button';
      out.title = 'Tag ud som sin egen linje';
      out.setAttribute('aria-label', `Tag ${koordFraLeafLabel(leaf)} ud som sin egen linje`);
      out.addEventListener('click', () => { close(); koordFraExtract(row, leaf); });
      line.appendChild(out);
    }
    list.appendChild(line);
  });
  pop.appendChild(list);
  // Reconnecting is for an answer matched to the wrong person (or to
  // nobody); a row typed here has nothing to reconnect.
  if (!fromForm) {
    close = siteOpenFieldPopup(anchor, pop);
    return;
  }
  pop.appendChild(el('div', 'koord-fra-link-heading', 'Forbundet til'));
  function addRow(label, selected, onPick) {
    const btn = el('button', 'site-list-row', label);
    btn.type = 'button';
    if (selected) btn.classList.add('site-list-selected');
    btn.addEventListener('click', () => { close(); onPick(); });
    pop.appendChild(btn);
  }
  const rename = (name) => {
    if (name === row.name) return;
    const oldName = row.name;
    row.name = name;
    koordFraAfterRename(row, oldName);
  };
  addRow('Ikke forbundet', !current, () => rename(typed[typed.length - 1] || row.name));
  const pick = (name) => () => rename(name);
  if (suggestion) addRow(`${suggestion} (forslag)`, current === suggestion, pick(suggestion));
  castNames.forEach((name) => {
    if (name !== suggestion) addRow(name, current === name, pick(name));
  });
  close = siteOpenFieldPopup(anchor, pop);
}

function koordFraTextInput(value, className, onInput) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'site-inline-field koord-mp-field ' + className;
  input.value = value || '';
  input.addEventListener('input', () => {
    onInput(input.value);
    koordFraUpdateSaveStatus();
  });
  return input;
}

function koordFraRowHasContent(row) {
  return Boolean((row.name || '').trim()) || Object.keys(row.days || {}).length > 0;
}

// A cast member without a saved row yet gets a row with this id, saved on
// the first cell typed in. Derived from the name, so two tabs starting the
// same person's row merge by id instead of making two (FNV-1a).
function koordFraCastRowId(name) {
  let h = 0x811c9dc5;
  for (const ch of koordFraNameKey(name)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 'c' + h.toString(16).padStart(8, '0');
}

// The rows to show: one per cast member (Manus's Cast list, the Sangboss
// included), alphabetically, then saved rows whose name isn't on it (an
// answer the import couldn't connect, an old row typed by hand).
function koordFraDisplayRows() {
  const byName = (a, b) => (a.name || '').localeCompare(b.name || '', 'da', { sensitivity: 'base' });
  const stored = fravaerDraft.rows;
  const used = new Set();
  const cast = koordFraCastNames().slice().sort((a, b) => a.localeCompare(b, 'da', { sensitivity: 'base' }));
  const castRows = cast.map((name) => {
    const key = koordFraNameKey(name);
    const row = stored.find((r) => !used.has(r) && koordFraNameKey(r.name) === key);
    if (row) { used.add(row); return row; }
    return { id: koordFraCastRowId(name), name, days: {} };
  });
  const others = stored.filter((r) => !used.has(r)).sort(byName);
  return { castRows, others };
}

// Structural render — on remove/save/range change, never on a keystroke
// (that would steal focus).
function renderFraGrid() {
  const mount = document.getElementById('koord-fra-grid');
  if (!mount || !fravaerDraft) return;
  mount.textContent = '';
  const days = koordLokalerDays(koordLokCurrentRange());
  const rows = fravaerDraft.rows;
  const { castRows, others } = koordFraDisplayRows();

  if (!days.length) {
    mount.appendChild(el('p', 'koord-lok-empty', 'Ingen øvedage i kalenderen i den valgte periode.'));
  }
  if (!castRows.length && !others.length) {
    mount.appendChild(el('p', 'koord-lok-empty', 'Ingen på rollelisten endnu. Navnene kommer fra Manus.'));
  }

  const wrap = el('div', 'koord-lok-table-wrap');
  const table = el('table', 'koord-lok-table site-sheet site-sheet-lines');
  const thead = el('thead');
  const headRow = el('tr');
  headRow.appendChild(el('th', 'koord-lok-th-room', 'Navn'));
  days.forEach((day) => {
    const d = parseIsoDate(day.date);
    const th = el('th', 'koord-lok-th-day');
    if (day.titles.length) {
      day.titles.forEach((t) => th.appendChild(el('div', 'koord-lok-th-title', t)));
      th.title = day.titles.join(' · ');
    }
    th.appendChild(el('div', 'koord-lok-th-date',
      `${DA_WEEKDAYS_SHORT[(d.getDay() + 6) % 7]} ${d.getDate()}/${d.getMonth() + 1}`));
    // The rehearsal's time from Kalender, so an absence can be read against it.
    // One line per event, like the titles above.
    day.times.forEach((t) => th.appendChild(el('div', 'koord-fra-th-time', `(${t})`)));
    headRow.appendChild(th);
  });
  headRow.appendChild(el('th', 'koord-lok-th-remove'));
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = el('tbody');
  function addRow(row, onCast) {
    const tr = el('tr', 'koord-lok-tr');

    // The name can't be edited here (it comes from the cast list); the
    // whole cell opens the menu of form answers behind it.
    const nameTd = el('td', 'koord-lok-td-room');
    const nameBtn = el('button', 'koord-fra-name-btn', (row.name || '').trim() || 'Uden navn');
    nameBtn.type = 'button';
    if (!onCast) nameBtn.classList.add('koord-fra-name-unknown');
    const tip = [(row.name || '').trim()];
    if (!onCast) tip.push('Ikke på rollelisten, så Øveplan kan ikke hente det');
    const typed = koordFraTypedNames(row);
    if (typed.length) tip.push(`Skrevet i formularen: ${typed.join(', ')}`);
    nameBtn.title = tip.filter(Boolean).join('\n');
    nameBtn.addEventListener('click', () => {
      siteToggleFieldPopup(nameBtn, () => koordFraOpenLinkMenu(nameBtn, row));
    });
    nameTd.appendChild(nameBtn);
    tr.appendChild(nameTd);

    days.forEach((day) => {
      const td = el('td', 'koord-lok-td-cell');
      const input = koordFraTextInput(row.days[day.date], 'koord-lok-cell-input', (v) => {
        // A cast member's first cell saves their row.
        if (!rows.includes(row)) rows.push(row);
        if (v.trim()) row.days[day.date] = v;
        else delete row.days[day.date];
        input.title = v;
      });
      input.title = row.days[day.date] || '';
      input.setAttribute('aria-label', `${row.name || 'Navn'} ${day.date}`);
      td.appendChild(input);
      tr.appendChild(td);
    });

    const removeTd = el('td', 'koord-lok-td-remove');
    // A cast member's row would just come back.
    if (!onCast) {
      removeTd.appendChild(koordLokRemoveBtn('Fjern linje', () => {
        const remove = () => {
          const idx = rows.indexOf(row);
          if (idx !== -1) rows.splice(idx, 1);
          koordFraUpdateSaveStatus();
          renderFraGrid();
        };
        if (!koordFraRowHasContent(row)) { remove(); return; }
        koordMpDeleteConfirm(
          row.name ? `Fjern "${row.name}"?` : 'Fjern denne linje?',
          (row.sources && row.sources.length) ? 'Linjen er hentet fra formularen og kommer ikke igen.' : null,
          remove
        );
      }));
    }
    tr.appendChild(removeTd);
    tbody.appendChild(tr);
  }
  castRows.forEach((row) => addRow(row, true));
  if (others.length) {
    const divider = el('tr', 'koord-fra-divider');
    const td = el('td', null, 'Ikke på rollelisten');
    td.colSpan = days.length + 2;
    divider.appendChild(td);
    tbody.appendChild(divider);
    others.forEach((row) => addRow(row, false));
  }
  table.appendChild(tbody);
  koordLokWireGridKeys(table);
  wrap.appendChild(table);
  mount.appendChild(wrap);
  // The header row follows the page down the sheet.
  siteStickyHead(table.tHead);
}

function koordFraPaintConnection() {
  const mount = document.getElementById('koord-fra-connection');
  if (!mount) return;
  mount.textContent = '';
  const conn = koordFraConnection;
  const text = el('span', 'koord-fra-connection-text',
    conn ? `Forbundet til: ${conn.formTitle || 'formular'}` : 'Ikke forbundet til en formular');
  if (conn && conn.formTitle) text.title = conn.formTitle;
  mount.appendChild(text);
  const btn = el('button', 'btn-small', conn ? 'Skift' : 'Forbind');
  btn.type = 'button';
  btn.addEventListener('click', koordFraOpenConnectModal);
  mount.appendChild(btn);
}

// "Øvning: 18. oktober 2026 (10:00–16:00)" (the Fravær template's labels)
// or "18/10" → ISO date; the year defaults to the Fra/Til window's.
function koordFraDateFromLabel(label) {
  const text = String(label || '').toLowerCase();
  const defaultYear = Number(koordLokCurrentRange().start.slice(0, 4));
  const iso = (y, m, d) => {
    const date = new Date(y, m - 1, d);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
    return koordLokIso(date);
  };
  let m = text.match(/(\d{1,2})\.\s*([a-zæøå]{3,})\.?(?:\s+(\d{4}))?/);
  if (m) {
    const month = DA_MONTHS.findIndex((name) => name.startsWith(m[2].slice(0, 3)));
    if (month !== -1) return iso(m[3] ? Number(m[3]) : defaultYear, month + 1, Number(m[1]));
  }
  m = text.match(/(\d{1,2})\/(\d{1,2})(?:[/-](\d{4}))?/);
  if (m) return iso(m[3] ? Number(m[3]) : defaultYear, Number(m[2]), Number(m[1]));
  return null;
}

async function koordFraOpenConnectModal() {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Forbind til formular');
  modal.classList.add('site-modal-md', 'koord-fra-connect-modal');
  const conn = koordFraConnection;
  if (conn) form.appendChild(el('p', 'koord-fra-connect-current', `Forbundet til: ${conn.formTitle || 'formular'}`));

  const status = el('p', 'koord-lok-hint', 'Indlæser formularer…');
  form.appendChild(status);
  const listResult = await koordBudgetApi('forms_admin_list', {});
  status.remove();
  if (!listResult.ok) {
    error.textContent = listResult.message || 'Kunne ikke hente formularer.';
    return;
  }
  // Newest first (ids start with a hex timestamp).
  const forms = (listResult.data.forms || []).slice().sort((a, b) => b.id.localeCompare(a.id));
  if (!forms.length) {
    form.appendChild(el('p', 'koord-lok-hint', 'Ingen formularer fundet.'));
    return;
  }
  const initialFormId = (conn && forms.some((f) => f.id === conn.formId)) ? conn.formId
    : (forms.find((f) => /frav/i.test(f.title || '')) || forms[0]).id;
  const formPicker = siteCreateDropdownField(
    forms.map((f) => ({ value: f.id, label: `${f.title || '(uden titel)'} (${f.responseCount} svar)` })),
    initialFormId);
  form.appendChild(siteEditField('Formular', formPicker));

  const fieldsMount = el('div');
  form.appendChild(fieldsMount);

  let current = null; // {formId, navnPicker, mappings: [{fieldId, checkbox, dateField}], reimport}

  async function loadForm(formId) {
    current = null;
    error.textContent = '';
    fieldsMount.replaceChildren(el('p', 'koord-lok-hint', 'Indlæser felter…'));
    const read = await koordBudgetApi('forms_admin_read', { formId });
    if (formPicker.value !== formId) return; // switched meanwhile
    fieldsMount.replaceChildren();
    if (!read.ok) {
      error.textContent = read.message || 'Kunne ikke hente formularen.';
      return;
    }
    const def = read.data.definition || {};
    const fields = (def.fields || []).concat((def.sections || []).flatMap((s) => s.fields || []))
      .filter((f) => f && f.id);
    if (!fields.length) {
      fieldsMount.appendChild(el('p', 'koord-lok-hint', 'Formularen har ingen felter.'));
      return;
    }
    const same = Boolean(conn && conn.formId === formId);
    const savedDays = (same && conn.dayFields && !Array.isArray(conn.dayFields)) ? conn.dayFields : {};
    const navnInitial = (same && fields.some((f) => f.id === conn.navnFieldId)) ? conn.navnFieldId
      : (fields.find((f) => /navn/i.test(f.label || '')) || fields[0]).id;
    const navnPicker = siteCreateDropdownField(fields.map((f) => ({ value: f.id, label: f.label || '(uden titel)' })), navnInitial);
    fieldsMount.appendChild(siteEditField('Navn-felt', navnPicker));

    fieldsMount.appendChild(el('h3', 'koord-step-heading', 'Felter → dage'));
    fieldsMount.appendChild(el('p', 'koord-lok-hint',
      'Hvert afkrydset felt bliver til fravær på dagen ved siden af. Datoen er læst ud af feltets titel.'));
    const list = el('div', 'koord-fra-map-list');
    fieldsMount.appendChild(list);
    const state = { formId, navnPicker, mappings: [], reimport: null };

    function renderMappings() {
      list.replaceChildren();
      state.mappings = [];
      fields.filter((f) => f.id !== navnPicker.value).forEach((f) => {
        const guess = savedDays[f.id] || koordFraDateFromLabel(f.label);
        const row = el('label', 'koord-fra-map-row');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'koord-fra-map-check';
        checkbox.checked = same ? Boolean(savedDays[f.id]) : Boolean(guess);
        row.appendChild(checkbox);
        const label = el('span', 'koord-fra-map-label', f.label || '(uden titel)');
        label.title = f.label || '';
        row.appendChild(label);
        const dateField = siteCreateDateField(guess || koordLokCurrentRange().start);
        dateField.addEventListener('change', () => { checkbox.checked = true; });
        row.appendChild(dateField);
        list.appendChild(row);
        state.mappings.push({ fieldId: f.id, checkbox, dateField });
      });
      if (!state.mappings.length) list.appendChild(el('p', 'koord-lok-hint', 'Ingen andre felter.'));
    }
    navnPicker.addEventListener('change', renderMappings);
    renderMappings();

    if (same) {
      const reimportRow = el('label', 'koord-fra-map-row koord-fra-reimport');
      const reimport = document.createElement('input');
      reimport.type = 'checkbox';
      reimport.className = 'koord-fra-map-check';
      reimportRow.appendChild(reimport);
      reimportRow.appendChild(el('span', null, 'Hent alle svar ind igen (svar fra samme person bliver lagt sammen)'));
      fieldsMount.appendChild(reimportRow);
      state.reimport = reimport;
    }
    fieldsMount.appendChild(el('p', 'koord-lok-hint',
      'Hvert svar bliver hentet ind én gang, og navnet forbindes til rollelisten, når det er entydigt. Flere svar fra samme person bliver til én linje, hvor det nyeste svar gælder for hver dag. Nye svar kommer automatisk med.'));
    current = state;
  }

  formPicker.addEventListener('change', () => loadForm(formPicker.value));

  if (conn) {
    const disconnectBtn = koordPillBtn('Fjern', 'site-btn-danger');
    disconnectBtn.addEventListener('click', () => {
      koordMpDeleteConfirm('Fjern forbindelsen?', 'Linjer, der er hentet ind, bliver ikke slettet.', async () => {
        const result = await koordBudgetApi('fravaer_save_connection', { formId: null });
        if (!result.ok) { siteShowToast(result.message || 'Kunne ikke fjerne forbindelsen.'); return; }
        close();
        koordFraTakeLive(result.data.data);
      });
    });
    actions.appendChild(disconnectBtn);
  }

  const connectBtn = koordPillBtn('Forbind', 'site-btn-success');
  connectBtn.addEventListener('click', async () => {
    if (!current) return;
    const dayFields = {};
    current.mappings.forEach((mp) => { if (mp.checkbox.checked) dayFields[mp.fieldId] = mp.dateField.value; });
    const formTitle = (forms.find((f) => f.id === current.formId) || {}).title || '';
    connectBtn.disabled = true;
    error.textContent = '';
    // Pending edits first, so the import merges onto what is saved.
    await koordFraAutosave.flush();
    const before = fravaerDraft ? fravaerDraft.rows.length : 0;
    const result = await koordBudgetApi('fravaer_save_connection', {
      formId: current.formId,
      formTitle,
      navnFieldId: current.navnPicker.value,
      dayFields,
      reimport: Boolean(current.reimport && current.reimport.checked),
    });
    connectBtn.disabled = false;
    if (!result.ok) {
      error.textContent = result.message || 'Kunne ikke forbinde.';
      return;
    }
    close();
    koordFraTakeLive(result.data.data);
    const added = fravaerDraft.rows.length - before;
    siteShowToast(added > 0 ? `Forbundet. ${added} ${added === 1 ? 'linje' : 'linjer'} hentet ind` : 'Forbundet');
  });
  actions.appendChild(connectBtn);

  await loadForm(initialFormId);
}

function renderFravaerCard(container) {
  const card = el('section', 'card koord-lok-card koord-fra-card');
  const body = koordCollapsibleCard(card, 'Fravær', KOORD_FRA_COLLAPSED_KEY);
  // Afslut revyen empties Fravær and its form (fravaer_reset); it stays a
  // blank section until Start ny revy (the server refuses saves and a new
  // connection until then).
  if (!koordConfig().currentProductionFolder) {
    body.appendChild(el('p', 'koord-lok-empty',
      'Der er ingen aktiv revy. Fravær kan bruges og forbindes til en formular igen, når en ny revy er startet under Arkivering.'));
    container.appendChild(card);
    return;
  }
  if (!koordFravaerDoc) {
    const mount = el('div');
    body.appendChild(mount);
    container.appendChild(card);
    koordLoadDocInto(mount, 'fravaer', (data) => {
      koordFravaerDoc = koordFravaerDoc || data || { rows: [], connection: null };
      koordFraRefreshed = true;
    }, () => { card.remove(); renderFravaerCard(container); });
    return;
  }
  koordFraEnsureDraft();

  const topRow = el('div', 'koord-lok-top');
  const hint = el('p', 'koord-lok-hint',
    'Samme dage som Lokalebooking, og alle fra Manus\' Cast list (med sangbossen). Skriv tidsrummet, personen er væk (fx 14:00-16:00, fra 15, til 13 eller hele dagen). Klik på et navn for at se formularsvarene bag det.');
  hint.appendChild(document.createElement('br'));
  hint.appendChild(document.createTextNode('Øveplan kan hente det ind under Fraværende revyster.'));
  topRow.appendChild(hint);
  const connection = el('div', 'koord-fra-connection');
  connection.id = 'koord-fra-connection';
  topRow.appendChild(connection);
  body.appendChild(topRow);

  const grid = el('div');
  grid.id = 'koord-fra-grid';
  body.appendChild(grid);

  const saveBar = el('div', 'koord-mp-save-bar koord-lok-save-bar');
  const saveGroup = el('div', 'koord-mp-save-group');
  const status = el('span', 'site-save-status koord-mp-save-status');
  status.id = 'koord-fra-save-status';
  saveGroup.appendChild(status);
  saveBar.appendChild(saveGroup);
  body.appendChild(saveBar);
  container.appendChild(card);

  renderFraGrid();
  koordFraPaintConnection();
  koordFraPaintSaveStatus();
  koordFraRefresh();
}

// ── Page render ──────────────────────────────────────────────
// Five top-level page tabs — Masterplan / Tjeklister & Fællesbeskeder /
// Revyster (js/revyster.js) / Lokaler & Fravær / Arkivering — each getting the
// full page width to work in, styled like the shared tab bar (.site-tabs,
// style.css).
// Replaces the earlier 2fr/1fr side-by-side layout, which read as
// cluttered with Masterplan's own grid squeezed into the wide column.
const KOORD_TABS = [
  { key: 'masterplan', label: 'Masterplan' },
  { key: 'tjeklister', label: 'Tjeklister & Fællesbeskeder' },
  { key: 'revyster', label: 'Revyster' },
  { key: 'lokaler', label: 'Lokaler & Fravær' },
  { key: 'arkivering', label: 'Arkivering' },
];
const KOORD_TAB_KEY = 'matrevy-koord-tab';
let koordActiveTab = KOORD_TABS.some((t) => t.key === localStorage.getItem(KOORD_TAB_KEY))
  ? localStorage.getItem(KOORD_TAB_KEY)
  : KOORD_TABS[0].key;

function renderKoordModeTabs(root) {
  const tabs = el('div', 'site-tabs');
  KOORD_TABS.forEach((tab) => {
    const btn = el('button', 'site-tab' + (tab.key === koordActiveTab ? ' active' : ''), tab.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      if (tab.key === koordActiveTab) return;
      koordActiveTab = tab.key;
      localStorage.setItem(KOORD_TAB_KEY, koordActiveTab);
      renderKoordinator(root);
    });
    tabs.appendChild(btn);
  });
  root.appendChild(tabs);
  siteShowActiveTab(tabs);
}

// "Arkivering" tab: a wide left "Guide til Arkivering" card
// (four sections — Teknikken, Manus, Afslut revyen, Start ny revy, see
// renderKoordGuide)
// and a narrow right column stacking "Budget" (which budget is active, see
// openKoordBudgetEditor), "Arkiv" (unchanged Rediger picker), and "Manus"
// (active-folder status only) — same 2fr/1fr layout as style.css's
// .dashboard-columns, page-scoped as .koord-columns since it only applies
// within this one tab.
function renderArkiveringCard(container) {
  const layout = el('div', 'koord-columns');

  const guideCard = el('section', 'card');
  const guideHead = el('div', 'card-head');
  guideHead.appendChild(el('h2', null, 'Guide til Arkivering'));
  guideCard.appendChild(guideHead);
  const guideBody = el('div');
  guideBody.id = 'koord-guide-body';
  guideCard.appendChild(guideBody);

  layout.appendChild(guideCard);

  const rightCol = el('div', 'koord-right-col');

  const manusCard = el('section', 'card');
  const manusHead = el('div', 'card-head');
  manusHead.appendChild(el('h2', null, 'Manus'));
  manusCard.appendChild(manusHead);
  const manusBody = el('div', 'koord-arkivering-row');
  manusBody.id = 'koord-manus-body';
  manusCard.appendChild(manusBody);
  rightCol.appendChild(manusCard);

  const budgetCard = el('section', 'card');
  const budgetHead = el('div', 'card-head');
  budgetHead.appendChild(el('h2', null, 'Budget'));
  budgetCard.appendChild(budgetHead);
  const budgetBody = el('div', 'koord-arkivering-row');
  budgetBody.id = 'koord-budget-body';
  budgetCard.appendChild(budgetBody);
  rightCol.appendChild(budgetCard);

  const arkivCard = el('section', 'card');
  const arkivHead = el('div', 'card-head');
  arkivHead.appendChild(el('h2', null, 'Arkiv'));
  arkivCard.appendChild(arkivHead);
  const arkivBody = el('div', 'koord-arkivering-row');
  arkivBody.id = 'koord-arkiv-body';
  arkivCard.appendChild(arkivBody);
  rightCol.appendChild(arkivCard);

  const loginsCard = el('section', 'card');
  loginsCard.id = 'koord-logins-card';
  rightCol.appendChild(loginsCard);

  const passwordsCard = el('section', 'card');
  passwordsCard.id = 'koord-passwords-card';
  rightCol.appendChild(passwordsCard);

  layout.appendChild(rightCol);

  container.appendChild(layout);
  renderKoordGuide();
  koordLoadChecklist();
  renderArkivSection();
  renderKoordManusSection();
  koordLoadBudgetYears();
  koordLoadLogins();
  koordLoadPasswords();
}

// ── Google, YouTube & Spotify logins ─────────────────────────
// One collapsible subsection per account (title + e-mail/password/phone),
// from the private admin-only koord_logins_read/_save actions (never in the
// public data or the repo). Every subsection starts collapsed on each load.
// Read-only until the pencil in the card head turns on edit mode: titles
// (and the card's own heading) become editable, the ⠿ handle drags a subsection to reorder it, "+" adds
// an account and ✕ removes one, all in a draft
// that the check mark saves at once (full replace) before leaving edit mode.
const KOORD_LOGIN_FIELDS = [
  { key: 'email', label: 'E-mail', type: 'email' },
  { key: 'password', label: 'Adgangskode', type: 'text' },
  { key: 'phone', label: 'Telefon', type: 'tel' },
];
let koordLogins = null;           // [{id, title, email, password, phone}] once loaded
let koordLoginsTitle = 'Google, YouTube & Spotify'; // the card's heading (server default too)
let koordLoginsDraft = null;      // copy being edited, while in edit mode
let koordLoginsTitleDraft = '';   // the heading being edited
let koordLoginsState = 'loading'; // 'loading' | 'ready' | 'failed'
let koordLoginsSaving = false;
const koordLoginsOpen = new Set(); // ids of expanded subsections (in memory only)
let koordLoginDragItem = null;     // the draft account being dragged by its handle

async function koordLoadLogins() {
  koordLoginsState = 'loading';
  renderKoordLoginsCard();
  const result = await koordBudgetApi('koord_logins_read', {});
  if (result.ok) {
    koordLogins = result.data.accounts;
    koordLoginsTitle = result.data.title || koordLoginsTitle;
    koordLoginsState = 'ready';
  } else {
    koordLoginsState = 'failed';
  }
  renderKoordLoginsCard();
}

function koordLoginNewId() {
  return 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function koordLoginHasContent(account) {
  return ['email', 'password', 'phone'].some((key) => (account[key] || '').trim() !== '');
}

function renderKoordLoginsCard() {
  const card = document.getElementById('koord-logins-card');
  if (!card) return;
  card.textContent = '';
  const editing = koordLoginsDraft !== null;
  card.classList.toggle('koord-logins-editing', editing);

  const head = el('div', 'card-head');
  if (editing) {
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'site-inline-field koord-logins-card-title';
    titleInput.value = koordLoginsTitleDraft;
    titleInput.placeholder = 'Google, YouTube & Spotify';
    titleInput.maxLength = 100;
    titleInput.readOnly = koordLoginsSaving;
    titleInput.setAttribute('aria-label', 'Overskrift');
    titleInput.addEventListener('input', () => { koordLoginsTitleDraft = titleInput.value; });
    head.appendChild(titleInput);
  } else {
    head.appendChild(el('h2', null, koordLoginsTitle));
  }
  const toggle = siteEditToggle(editing, () => {
    if (editing) { koordSaveLogins(); return; }
    koordLoginsDraft = koordLogins.map((account) => Object.assign({}, account));
    koordLoginsTitleDraft = koordLoginsTitle;
    renderKoordLoginsCard();
  }, { editLabel: 'Rediger', doneLabel: 'Gem og afslut redigering' });
  toggle.disabled = koordLoginsState !== 'ready' || koordLoginsSaving;
  head.appendChild(toggle);
  card.appendChild(head);

  if (koordLoginsState !== 'ready') {
    card.appendChild(el('p', 'koord-status-value', koordLoginsState === 'loading'
      ? 'Indlæser…'
      : 'Kunne ikke hente login-oplysningerne.'));
    return;
  }

  const accounts = editing ? koordLoginsDraft : koordLogins;
  if (!accounts.length && !editing) {
    card.appendChild(el('p', 'koord-status-value', 'Ingen logins endnu.'));
  }
  accounts.forEach((account) => card.appendChild(koordBuildLoginSection(account, editing)));

  if (editing) {
    const addRow = el('div', 'koord-login-add');
    const addBtn = el('button', 'site-icon-btn site-add-plus', '+');
    addBtn.type = 'button';
    addBtn.title = 'Tilføj login';
    addBtn.setAttribute('aria-label', 'Tilføj login');
    addBtn.disabled = koordLoginsSaving;
    addBtn.addEventListener('click', () => {
      const account = { id: koordLoginNewId(), title: '', email: '', password: '', phone: '' };
      koordLoginsDraft.push(account);
      koordLoginsOpen.add(account.id);
      renderKoordLoginsCard();
      const input = card.querySelector(`[data-login-id="${account.id}"] .koord-login-title-input`);
      if (input) input.focus();
    });
    addRow.appendChild(addBtn);
    // Drop tail: dropping here moves the dragged account to the end.
    koordWireDropHighlight(addRow, () => {
      if (koordLoginDragItem) koordMoveDraftItem(koordLoginsDraft, koordLoginDragItem, null, renderKoordLoginsCard);
    });
    card.appendChild(addRow);
  }
}

function koordBuildLoginSection(account, editing) {
  const isOpen = koordLoginsOpen.has(account.id);
  const section = el('div', 'koord-login-section');
  section.dataset.loginId = account.id;
  const locked = koordLoginsSaving;

  const head = el('div', 'koord-login-head');
  if (editing && !locked) {
    // Only the handle is draggable, so the inputs keep normal text selection.
    const handle = el('span', 'boss-manage-drag-handle koord-login-handle', '⠿');
    handle.title = 'Træk for at flytte';
    handle.draggable = true;
    handle.addEventListener('dragstart', (e) => {
      koordLoginDragItem = account;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', account.id);
      const ghost = koordMpGetDragImageEl();
      ghost.replaceChildren(el('div', 'koord-mp-drag-image-line', (account.title || '').trim() || 'Uden navn'));
      e.dataTransfer.setDragImage(ghost, 12, 16);
    });
    handle.addEventListener('dragend', () => { koordLoginDragItem = null; });
    head.appendChild(handle);
    koordWireDropHighlight(section, () => {
      if (koordLoginDragItem && koordLoginDragItem !== account) {
        koordMoveDraftItem(koordLoginsDraft, koordLoginDragItem, account, renderKoordLoginsCard);
      }
    });
  }
  const chevron = el('button', 'site-collapse koord-login-toggle');
  chevron.type = 'button';
  chevron.setAttribute('aria-expanded', String(isOpen));
  chevron.appendChild(el('span', 'site-chevron', '▾'));
  if (!editing) chevron.appendChild(el('span', 'koord-login-title', account.title || 'Uden navn'));
  chevron.setAttribute('aria-label', isOpen ? 'Fold sammen' : 'Fold ud');
  chevron.addEventListener('click', () => {
    if (isOpen) koordLoginsOpen.delete(account.id); else koordLoginsOpen.add(account.id);
    renderKoordLoginsCard();
  });
  head.appendChild(chevron);

  if (editing) {
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'site-inline-field koord-login-title-input';
    titleInput.value = account.title || '';
    titleInput.placeholder = 'Navn, fx Instagram';
    titleInput.maxLength = 200;
    titleInput.readOnly = locked;
    titleInput.addEventListener('input', () => { account.title = titleInput.value; });
    head.appendChild(titleInput);

    const remove = koordLokIconBtn('Fjern', koordLokIcon('0 0 16 16', '13', '1.6', ['M4 4l8 8', 'M12 4l-8 8']));
    remove.classList.add('site-icon-btn-danger');
    remove.disabled = locked;
    remove.addEventListener('click', () => {
      const drop = () => {
        koordLoginsDraft = koordLoginsDraft.filter((a) => a !== account);
        renderKoordLoginsCard();
      };
      if (koordLoginHasContent(account)) openRemoveLoginConfirm(account, drop);
      else drop();
    });
    head.appendChild(remove);
  }
  section.appendChild(head);

  if (isOpen) {
    const list = el('div', 'koord-login-fields');
    KOORD_LOGIN_FIELDS.forEach((field) => {
      const row = el('label', 'koord-login-row');
      row.appendChild(el('span', 'koord-login-label', field.label));
      const input = document.createElement('input');
      input.type = field.type;
      input.className = 'site-inline-field site-field-labeled koord-login-input';
      input.value = account[field.key] || '';
      input.readOnly = !editing || locked;
      input.maxLength = 200;
      input.autocomplete = 'off';
      input.spellcheck = false;
      if (!editing) input.placeholder = '-';
      input.addEventListener('input', () => { account[field.key] = input.value; });
      row.appendChild(input);
      list.appendChild(row);
    });
    section.appendChild(list);
  }
  return section;
}

function openRemoveLoginConfirm(account, onConfirm) {
  const { modal, form, actions, close } = siteOpenModalWithClose(`Fjern "${account.title || 'Uden navn'}"?`);
  modal.classList.add('site-confirm-modal');
  form.appendChild(el('p', 'koord-arkiv-confirm-text', 'Login-oplysningerne fjernes, når du gemmer med fluebenet.'));
  const confirmBtn = koordPillBtn('Fjern', 'site-btn-danger');
  confirmBtn.addEventListener('click', () => { close(); onConfirm(); });
  actions.appendChild(confirmBtn);
}

async function koordSaveLogins() {
  const accounts = koordLoginsDraft.map((account) => ({
    id: account.id,
    title: (account.title || '').trim(),
    email: (account.email || '').trim(),
    password: (account.password || '').trim(),
    phone: (account.phone || '').trim(),
  }));
  koordLoginsSaving = true;
  renderKoordLoginsCard();
  const result = await koordBudgetApi('koord_logins_save', { title: koordLoginsTitleDraft.trim(), accounts });
  koordLoginsSaving = false;
  if (result.ok) {
    koordLogins = result.data.accounts;
    koordLoginsTitle = result.data.title;
    koordLoginsDraft = null;
    siteShowToast('Gemt');
  } else if (result.message) {
    siteShowToast(result.message);
  }
  renderKoordLoginsCard();
}

// ── Adgangskoder (satyr/revyst/boss) ─────────────────────────
// The site's shared passwords below admin, from the private admin-only
// koord_passwords_read/_save actions (KOORD_DATA_DIR/passwords.json; the
// admin password itself only ever lives in Coolify). One collapsible
// subsection per level, all collapsed on every load (in memory only), so
// the passwords aren't on screen when Koordinator is shown to a room.
// The pencil opens all three as fields; the check mark asks for the admin
// password again in a modal before saving. An empty field = the server
// falls back to the Coolify env var (for satyr: off if that's unset too).
const KOORD_PASSWORD_LEVELS = [
  { key: 'boss', label: 'Boss' },
  { key: 'revyst', label: 'Revyst' },
  { key: 'satyr', label: 'Satyr' },
];
const KOORD_PASSWORD_MIN = 6;
const KOORD_PASSWORD_MAX = 100;
let koordPasswords = null;          // the server's reply: {boss, revyst, satyr, source, updatedAt}
let koordPasswordsDraft = null;     // {boss, revyst, satyr} while in edit mode
let koordPasswordsState = 'loading'; // 'loading' | 'ready' | 'failed'
let koordPasswordsSaving = false;
let koordPasswordsError = '';       // the draft's validation message, shown under the fields
const koordPasswordsOpen = new Set(); // expanded levels (in memory only)

async function koordLoadPasswords() {
  koordPasswordsState = 'loading';
  renderKoordPasswordsCard();
  const result = await koordBudgetApi('koord_passwords_read', {});
  if (result.ok) {
    koordPasswords = result.data;
    koordPasswordsState = 'ready';
  } else {
    koordPasswordsState = 'failed';
  }
  renderKoordPasswordsCard();
}

// What the saved value turns into: '' = whatever Coolify has.
function koordPasswordStoredValue(level) {
  return koordPasswords.source[level] === 'site' ? koordPasswords[level] : '';
}

function koordPasswordStatusText(level) {
  const source = koordPasswords.source[level];
  if (source === 'off') return 'Slået fra (ingen satyr-login)';
  if (source === 'coolify') return 'Fra Coolify';
  const at = koordPasswords.updatedAt && koordPasswords.updatedAt[level];
  return at ? `Ændret ${formatDaDate(at.slice(0, 10))}` : 'Sat her';
}

// Same rules as koord_passwords_save, so most mistakes show before the modal.
// Only compares the values typed here (the admin password isn't known).
function koordValidatePasswordDraft(draft) {
  for (const { key, label } of KOORD_PASSWORD_LEVELS) {
    const value = draft[key].trim();
    if (value === '') continue;
    if (value.length < KOORD_PASSWORD_MIN) return `${label}: mindst ${KOORD_PASSWORD_MIN} tegn.`;
    if (value.length > KOORD_PASSWORD_MAX) return `${label}: højst ${KOORD_PASSWORD_MAX} tegn.`;
  }
  const effective = KOORD_PASSWORD_LEVELS.map(({ key, label }) => ({
    label,
    value: draft[key].trim() || (koordPasswords.source[key] === 'site' ? '' : koordPasswords[key]),
  }));
  for (let i = 0; i < effective.length; i++) {
    for (let j = i + 1; j < effective.length; j++) {
      if (effective[i].value && effective[i].value === effective[j].value) {
        return `${effective[i].label} og ${effective[j].label} må ikke have samme adgangskode.`;
      }
    }
  }
  return '';
}

function renderKoordPasswordsCard() {
  const card = document.getElementById('koord-passwords-card');
  if (!card) return;
  card.textContent = '';
  const editing = koordPasswordsDraft !== null;

  const head = el('div', 'card-head');
  head.appendChild(el('h2', null, 'Adgangskoder'));
  const toggle = siteEditToggle(editing, () => {
    if (editing) { koordFinishPasswordEdit(); return; }
    koordPasswordsDraft = {};
    KOORD_PASSWORD_LEVELS.forEach(({ key }) => { koordPasswordsDraft[key] = koordPasswordStoredValue(key); });
    koordPasswordsError = '';
    renderKoordPasswordsCard();
  }, { editLabel: 'Rediger', doneLabel: 'Gem og afslut redigering' });
  toggle.disabled = koordPasswordsState !== 'ready' || koordPasswordsSaving;
  head.appendChild(toggle);
  card.appendChild(head);

  if (koordPasswordsState !== 'ready') {
    card.appendChild(el('p', 'koord-status-value', koordPasswordsState === 'loading'
      ? 'Indlæser…'
      : 'Kunne ikke hente adgangskoderne.'));
    return;
  }

  KOORD_PASSWORD_LEVELS.forEach(({ key, label }) => {
    const isOpen = editing || koordPasswordsOpen.has(key);
    const section = el('div', 'koord-login-section');
    const sectionHead = el('div', 'koord-login-head');
    if (editing) {
      // Every level is open while editing, so no toggle, just its name.
      sectionHead.appendChild(el('span', 'koord-login-title koord-password-level', label));
    } else {
      const chevron = el('button', 'site-collapse koord-login-toggle');
      chevron.type = 'button';
      chevron.setAttribute('aria-expanded', String(isOpen));
      chevron.setAttribute('aria-label', isOpen ? 'Fold sammen' : 'Fold ud');
      chevron.appendChild(el('span', 'site-chevron', '▾'));
      chevron.appendChild(el('span', 'koord-login-title', label));
      chevron.addEventListener('click', () => {
        if (isOpen) koordPasswordsOpen.delete(key); else koordPasswordsOpen.add(key);
        renderKoordPasswordsCard();
      });
      sectionHead.appendChild(chevron);
    }
    section.appendChild(sectionHead);

    if (isOpen) {
      const list = el('div', 'koord-login-fields');
      const row = el('label', 'koord-login-row');
      row.appendChild(el('span', 'koord-login-label', 'Adgangskode'));
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'site-inline-field site-field-labeled koord-login-input';
      input.value = editing ? koordPasswordsDraft[key] : koordPasswords[key];
      input.readOnly = !editing || koordPasswordsSaving;
      input.maxLength = KOORD_PASSWORD_MAX;
      input.autocomplete = 'off';
      input.spellcheck = false;
      // Empty = the Coolify value, or (satyr without one) no satyr login.
      input.placeholder = !editing ? '-' : (koordPasswords.fallback[key] ? 'Fra Coolify' : 'Slået fra');
      input.addEventListener('input', () => { koordPasswordsDraft[key] = input.value; });
      row.appendChild(input);
      list.appendChild(row);
      if (!editing) {
        const statusRow = el('div', 'koord-login-row');
        statusRow.appendChild(el('span', 'koord-login-label', 'Status'));
        statusRow.appendChild(el('span', 'koord-password-status', koordPasswordStatusText(key)));
        list.appendChild(statusRow);
      }
      section.appendChild(list);
    }
    card.appendChild(section);
  });

  if (editing) {
    card.appendChild(el('p', 'site-hint koord-password-hint',
      'Et tomt felt bruger adgangskoden fra Coolify. '
      + 'Brug ikke en adgangskode, du bruger andre steder.'));
    if (koordPasswordsError) card.appendChild(el('p', 'koord-password-error', koordPasswordsError));
  }
}

function koordFinishPasswordEdit() {
  const draft = {};
  KOORD_PASSWORD_LEVELS.forEach(({ key }) => { draft[key] = koordPasswordsDraft[key].trim(); });
  const changed = KOORD_PASSWORD_LEVELS.some(({ key }) => draft[key] !== koordPasswordStoredValue(key));
  if (!changed) {
    koordPasswordsDraft = null;
    koordPasswordsError = '';
    renderKoordPasswordsCard();
    return;
  }
  koordPasswordsError = koordValidatePasswordDraft(draft);
  if (koordPasswordsError) { renderKoordPasswordsCard(); return; }
  koordPasswordsError = '';
  renderKoordPasswordsCard();
  openPasswordsConfirm(draft);
}

function openPasswordsConfirm(draft) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Skift adgangskoder?');
  modal.classList.add('site-confirm-modal');
  form.appendChild(el('p', 'site-confirm-sub', 'Alle, der er logget ind med en ændret adgangskode, skal logge ind igen.'));
  const input = document.createElement('input');
  input.type = 'password';
  input.autocomplete = 'current-password';
  form.appendChild(siteEditField('Din admin-adgangskode', input));
  const confirmBtn = koordPillBtn('Skift', 'site-btn-success');
  actions.appendChild(confirmBtn);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') confirmBtn.click(); });

  confirmBtn.addEventListener('click', async () => {
    const adminPassword = input.value.trim();
    if (!adminPassword) { error.textContent = 'Skriv din admin-adgangskode.'; return; }
    confirmBtn.disabled = true;
    error.textContent = '';
    koordPasswordsSaving = true;
    renderKoordPasswordsCard();
    const result = await koordBudgetApi('koord_passwords_save', Object.assign({ adminPassword }, draft));
    koordPasswordsSaving = false;
    confirmBtn.disabled = false;
    if (result.ok) {
      koordPasswords = result.data;
      koordPasswordsDraft = null;
      close();
      siteShowToast('Adgangskoderne er skiftet');
    } else if (result.error === 'wrong_admin_password') {
      error.textContent = 'Forkert admin-adgangskode.';
      input.select();
    } else if (result.error === 'password_collision') {
      // Typically the admin password, which the client doesn't know.
      koordPasswordsError = 'En af adgangskoderne er den samme som en anden adgangskode (måske admin). Vælg en anden.';
      close();
    } else if (result.error === 'invalid_password_format') {
      koordPasswordsError = `Adgangskoder skal være ${KOORD_PASSWORD_MIN} til ${KOORD_PASSWORD_MAX} tegn.`;
      close();
    } else {
      error.textContent = result.message || 'Kunne ikke gemme. Prøv igen.';
    }
    renderKoordPasswordsCard();
  });
  input.focus();
}

// Right-column "Manus" card: just the active-production-folder status, no
// edit action here (that's the guide card's own "Afslut revyen"/"Start ny
// revy" steps) — mirrors the Budget/Arkiv cards' own koord-arkivering-row
// shape but as a plain status line.
function renderKoordManusSection() {
  const container = document.getElementById('koord-manus-body');
  if (!container) return;
  container.textContent = '';
  const folder = koordCurrentFolder();
  container.appendChild(el('span', null, folder
    ? `Aktiv produktionsmappe: ${folder}`
    : 'Ingen aktiv produktionsmappe.'));
}

// ── Tjeklister & Fællesbeskeder ──────────────────────────────
// Google Keep-style notes in two columns, "Tjekliste" and "Fællesbeskeder".
// Every note is either free text or a checklist (switchable; a ticked item
// is crossed out in place), has a colour, folds up to its title (per
// browser) and drags by its ⠿ handle (within a column or across). Private, admin-only
// store (KOORD_DATA_DIR/notes.json via the koord_notes_* actions), written
// one note at a time like Fællesspisning's rows: text commits when its field
// loses focus, everything else at once; commits on one note are chained on
// note._inFlight. Title/text/colour: last save wins; a checklist's items are
// merged (koordMergeNoteItems), so items added by several people all stay. A new note stays a local draft until it has content.
const KOORD_NOTE_COLUMNS = [
  { key: 'tjekliste', label: 'Tjekliste', empty: 'Ingen tjeklister endnu.' },
  { key: 'beskeder', label: 'Fællesbeskeder', empty: 'Ingen fællesbeskeder endnu.' },
];
// Mirrors koord_note_colors() in update-data.php.
const KOORD_NOTE_COLORS = [
  { key: '', label: 'Ingen farve' },
  { key: 'yellow', label: 'Gul' },
  { key: 'orange', label: 'Orange' },
  { key: 'red', label: 'Rød' },
  { key: 'green', label: 'Grøn' },
  { key: 'blue', label: 'Blå' },
  { key: 'purple', label: 'Lilla' },
  { key: 'grey', label: 'Grå' },
];
const KOORD_NOTE_MAX_INDENT = 3; // mirrors the server's allowed indent levels (0-3)
let koordNotes = null;             // [{id?, column, kind, title, text, items, color, …}] in server order
let koordNotesState = 'loading';   // 'loading' | 'ready' | 'failed'
let koordNotesMessage = '';
let koordNotesPending = 0;         // commits not yet answered
let koordNoteDragItem = null;
let koordNoteKeySeq = 0;
// Ids of collapsed notes (only the title shows), remembered per browser.
const KOORD_NOTES_COLLAPSED_KEY = 'matrevy-koord-notes-collapsed';
const koordNotesCollapsed = new Set((() => {
  try { return JSON.parse(localStorage.getItem(KOORD_NOTES_COLLAPSED_KEY)) || []; } catch (e) { return []; }
})());

function koordNoteIsCollapsed(note) {
  return koordNotesCollapsed.has(note.id || note._key);
}

function koordToggleNoteCollapsed(note) {
  const key = note.id || note._key;
  if (koordNotesCollapsed.has(key)) koordNotesCollapsed.delete(key); else koordNotesCollapsed.add(key);
  try {
    // Only saved notes are remembered; a draft's key dies with the page.
    localStorage.setItem(KOORD_NOTES_COLLAPSED_KEY, JSON.stringify([...koordNotesCollapsed].filter((k) => !/^n\d+$/.test(k))));
  } catch (e) { /* storage unavailable: collapse for this page load only */ }
  koordRerenderNote(note);
}

window.addEventListener('beforeunload', (e) => {
  if (koordNotesPending > 0) { e.preventDefault(); e.returnValue = ''; }
});
if (typeof siteRegisterUnsavedCheck === 'function') siteRegisterUnsavedCheck(() => koordNotesPending > 0);

function koordNoteItemId() {
  return 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function koordNoteFromServer(note) {
  const copy = {
    id: note.id,
    column: note.column,
    kind: note.kind === 'list' ? 'list' : 'text',
    title: note.title || '',
    text: note.text || '',
    items: (note.items || []).map((item) => Object.assign({}, item)),
    color: note.color || '',
    archive: note.archive || null,
  };
  copy._key = 'n' + (++koordNoteKeySeq);
  copy._saved = JSON.stringify(koordNotePayload(copy));
  return copy;
}

// What the server stores for a note (empty checklist items are left out).
function koordNotePayload(note) {
  const payload = {
    column: note.column,
    kind: note.kind,
    title: note.title.replace(/[\x00-\x1f\x7f]/g, ' ').trim(),
    text: note.kind === 'text' ? note.text : '',
    items: note.kind === 'list'
      ? note.items.filter((item) => item.text.trim() !== '').map((item) => ({ id: item.id, text: item.text.trim(), done: item.done, indent: item.indent || 0 }))
      : [],
    color: note.color,
  };
  if (note.id) payload.id = note.id;
  return payload;
}

function koordNoteHasContent(note) {
  return note.title.trim() !== '' || note.text.trim() !== '' || note.items.some((item) => item.text.trim() !== '');
}

// The first saved note after `note` in its column (where the server should
// put it), or null for the end of the column.
function koordNoteBeforeId(note) {
  const idx = koordNotes.indexOf(note);
  for (let i = idx + 1; i < koordNotes.length; i++) {
    if (koordNotes[i].column === note.column && koordNotes[i].id) return koordNotes[i].id;
  }
  return null;
}

// Queues `task(note)` behind the note's earlier commits.
function koordNoteChain(note, task) {
  koordNotesPending++;
  const prev = note._inFlight || Promise.resolve();
  note._inFlight = prev.then(() => task(note)).catch(() => {}).finally(() => { koordNotesPending--; });
}

// Mirrors koord_note_merge_items() in update-data.php: a three-way merge
// of checklist items, used on a save's reply so items others added show up
// without losing anything typed here while the save was on its way.
function koordMergeNoteItems(base, mine, theirs) {
  const baseById = new Map(base.map((item) => [item.id, item]));
  const theirsById = new Map(theirs.map((item) => [item.id, item]));
  const mineIds = new Set();
  const out = [];
  mine.forEach((item) => {
    mineIds.add(item.id);
    const b = baseById.get(item.id);
    const t = theirsById.get(item.id);
    if (t) {
      out.push({
        id: item.id,
        text: b && item.text.trim() === b.text ? t.text : item.text,
        done: b && item.done === b.done ? t.done : item.done,
        indent: b && (item.indent || 0) === (b.indent || 0) ? (t.indent || 0) : (item.indent || 0),
      });
    } else if (!b || item.text.trim() !== b.text || item.done !== b.done || (item.indent || 0) !== (b.indent || 0)) {
      out.push(item);
    }
  });
  theirs.forEach((item) => {
    if (!mineIds.has(item.id) && !baseById.has(item.id)) out.push(Object.assign({}, item));
  });
  return out;
}

function koordNoteItemsEqual(a, b) {
  return a.length === b.length && a.every((item, i) => item.id === b[i].id && item.text === b[i].text
    && item.done === b[i].done && (item.indent || 0) === (b[i].indent || 0));
}

function koordNoteCommit(note) {
  if (!note.id && !note._creating && !koordNoteHasContent(note)) return;
  if (!note.id) note._creating = true;
  note._editSeq = (note._editSeq || 0) + 1;
  const seq = note._editSeq;
  koordNoteChain(note, async () => {
    if (note._deleted) return;
    const payload = koordNotePayload(note);
    // Nothing changed since the last save: skip the request.
    if (note.id && JSON.stringify(payload) === note._saved) return;
    const body = { note: payload };
    if (!note.id) body.beforeId = koordNoteBeforeId(note);
    else if (payload.kind === 'list') body.baseItems = JSON.parse(note._saved).items;
    const result = await koordBudgetApi('koord_notes_upsert', body);
    if (result.ok) {
      const saved = result.data.note;
      const sentItems = payload.items;
      note.id = saved.id;
      payload.id = note.id;
      payload.items = (saved.items || []).map((item) => ({ id: item.id, text: item.text, done: item.done, indent: item.indent || 0 }));
      note._saved = JSON.stringify(payload);
      // Someone else's checklist items came back in the merge: show them.
      if (note.kind === 'list' && saved.kind === 'list') {
        const merged = koordMergeNoteItems(sentItems, note.items, payload.items);
        if (!koordNoteItemsEqual(merged, note.items)) {
          note.items = merged;
          koordRerenderNote(note);
        }
      }
      return;
    }
    if (/not_found/.test(result.message || '')) {
      siteShowToast('Noten er slettet af en anden.');
      note._deleted = true;
      koordNotes = koordNotes.filter((n) => n !== note);
      renderKoordNotes();
      return;
    }
    if (result.message) siteShowToast(result.message);
    if (seq !== note._editSeq) return;
    if (!note.id) {
      note._creating = false; // stays as a local draft, retried on the next edit
      return;
    }
    Object.assign(note, JSON.parse(note._saved));
    note.items = note.items.map((item) => Object.assign({}, item));
    koordRerenderNote(note);
  });
}

async function koordLoadNotes() {
  if (location.protocol === 'file:') {
    koordNotesState = 'failed';
    koordNotesMessage = 'Kun tilgængelig online.';
    renderKoordNotes();
    return;
  }
  koordNotesState = 'loading';
  renderKoordNotes();
  const result = await koordBudgetApi('koord_notes_read', {});
  if (result.ok) {
    koordNotes = (result.data.notes || []).map(koordNoteFromServer);
    koordNotesState = 'ready';
  } else {
    koordNotesState = 'failed';
    koordNotesMessage = result.message || 'Kunne ikke hente noterne.';
  }
  renderKoordNotes();
}

// On a phone (one column, ≤719px) each column card folds up by a tap on its
// top row; the folded columns are remembered per browser. Wider screens
// always show both columns open (the CSS only hides inside the breakpoint).
const KOORD_NOTES_COLS_CLOSED_KEY = 'matrevy-koord-notes-cols-closed';
const koordNotesColsClosed = new Set((() => {
  try { return JSON.parse(localStorage.getItem(KOORD_NOTES_COLS_CLOSED_KEY)) || []; } catch (e) { return []; }
})());
const koordNotesNarrow = window.matchMedia('(max-width: 719px)');

function koordSetNotesColumnClosed(card, columnKey, closed) {
  if (closed) koordNotesColsClosed.add(columnKey); else koordNotesColsClosed.delete(columnKey);
  try { localStorage.setItem(KOORD_NOTES_COLS_CLOSED_KEY, JSON.stringify([...koordNotesColsClosed])); } catch (e) { /* this page load only */ }
  card.classList.toggle('koord-notes-card-closed', closed);
  card.querySelector('.koord-notes-col-head').setAttribute('aria-expanded', String(!closed));
}

function renderTjeklisterCard(container) {
  const layout = el('div', 'koord-notes-columns');
  KOORD_NOTE_COLUMNS.forEach((column) => {
    const closed = koordNotesColsClosed.has(column.key);
    const card = el('section', 'card koord-notes-card' + (closed ? ' koord-notes-card-closed' : ''));
    const head = el('div', 'card-head koord-notes-col-head');
    head.setAttribute('aria-expanded', String(!closed));
    const titleWrap = el('div', 'koord-notes-col-title');
    titleWrap.appendChild(el('span', 'site-chevron koord-notes-col-chevron', '▾'));
    titleWrap.appendChild(el('h2', null, column.label));
    head.appendChild(titleWrap);
    head.addEventListener('click', (e) => {
      if (!koordNotesNarrow.matches || e.target.closest('button')) return;
      koordSetNotesColumnClosed(card, column.key, !koordNotesColsClosed.has(column.key));
    });
    // One "+" top right: a new checklist (switch it to text in its tool row).
    // A plain .btn-small "+", the same as Kalender's add button on a phone.
    const add = el('button', 'btn-small koord-notes-add', '+');
    add.type = 'button';
    add.title = 'Ny tjekliste';
    add.setAttribute('aria-label', 'Ny tjekliste');
    add.addEventListener('click', () => {
      if (koordNotesNarrow.matches && koordNotesColsClosed.has(column.key)) koordSetNotesColumnClosed(card, column.key, false);
      koordAddNote(column.key, 'list');
    });
    head.appendChild(add);
    card.appendChild(head);
    const body = el('div', 'koord-notes-list');
    body.id = `koord-notes-${column.key}`;
    card.appendChild(body);
    layout.appendChild(card);
  });
  container.appendChild(layout);
  koordLoadNotes();
}

function koordAddNote(column, kind) {
  if (koordNotesState !== 'ready') return;
  const note = koordNoteFromServer({ column, kind, title: '', text: '', items: [], color: '' });
  delete note.id;
  if (kind === 'list') note.items.push({ id: koordNoteItemId(), text: '', done: false });
  const firstIdx = koordNotes.findIndex((n) => n.column === column);
  if (firstIdx === -1) koordNotes.push(note); else koordNotes.splice(firstIdx, 0, note);
  renderKoordNotes();
  const input = document.querySelector(`[data-note-key="${note._key}"] .koord-note-title`);
  if (input) input.focus();
}

// Copies a note (this year's or a closed revy's) to the top of this year's
// notes in the same column: same title, text and colour, a checklist's
// items with fresh ids and no ticks. Saved right away as a new note.
function koordCopyNote(source) {
  if (koordNotesState !== 'ready') return;
  const note = koordNoteFromServer({
    column: source.column,
    kind: source.kind,
    title: source.title,
    text: source.text,
    items: source.items
      .filter((item) => item.text.trim() !== '')
      .map((item) => ({ id: koordNoteItemId(), text: item.text, done: false, indent: item.indent || 0 })),
    color: source.color,
  });
  delete note.id;
  const firstIdx = koordNotes.findIndex((n) => n.column === note.column);
  if (firstIdx === -1) koordNotes.push(note); else koordNotes.splice(firstIdx, 0, note);
  koordNotesCollapsed.delete(note._key);
  renderKoordNotes();
  koordNoteCommit(note);
  const card = document.querySelector(`[data-note-key="${note._key}"]`);
  if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  siteShowToast('Kopieret til toppen');
}

function openCopyNoteConfirm(note) {
  const isList = note.kind === 'list';
  const { modal, form, actions, close } = siteOpenModalWithClose(`Kopier denne ${isList ? 'tjekliste' : 'note'} til toppen?`);
  modal.classList.add('site-confirm-modal');
  const column = KOORD_NOTE_COLUMNS.find((c) => c.key === note.column);
  form.appendChild(el('p', 'koord-arkiv-confirm-text', isList
    ? `Kopien lægges øverst i årets ${column ? column.label : ''}. Alle punkter starter uden flueben.`
    : `Kopien lægges øverst i årets ${column ? column.label : ''}.`));
  const confirmBtn = koordPillBtn('Kopier', 'site-btn-success');
  confirmBtn.addEventListener('click', () => { close(); koordCopyNote(note); });
  actions.appendChild(confirmBtn);
}

// Which revy a note belongs to: '' = the current one, else the folder of
// the closed revy it was filed under by Afslut revyen (koord_notes_archive).
function koordNoteGroup(note) {
  return note.archive ? note.archive.folder : '';
}

// Closed revys that have notes, newest first: [{folder, name}].
function koordNoteArchives() {
  const byFolder = new Map();
  koordNotes.forEach((note) => {
    if (!note.archive) return;
    const known = byFolder.get(note.archive.folder);
    if (!known || (note.archive.at || '') > known.at) {
      byFolder.set(note.archive.folder, { folder: note.archive.folder, name: note.archive.name || note.archive.folder, at: note.archive.at || '' });
    }
  });
  return [...byFolder.values()].sort((a, b) => b.at.localeCompare(a.at));
}

// The notes of one column and revy, plus a drop tail that puts a dragged
// note last there.
function koordBuildNoteGroup(column, group, emptyText) {
  const frag = document.createDocumentFragment();
  const notes = koordNotes.filter((note) => note.column === column && koordNoteGroup(note) === group);
  notes.forEach((note) => frag.appendChild(koordBuildNote(note)));
  const tail = el('div', 'koord-note-drop-tail', notes.length ? null : emptyText);
  koordWireDropHighlight(tail, () => koordDropNote(column, null, group));
  frag.appendChild(tail);
  return frag;
}

// "<Column> (<revy>)" sections for the closed revys, collapsed on every load.
const koordNotesArchiveOpen = new Set(); // `${column}:${folder}` of expanded sections

function renderKoordNotes() {
  KOORD_NOTE_COLUMNS.forEach((column) => {
    const list = document.getElementById(`koord-notes-${column.key}`);
    if (!list) return;
    list.textContent = '';
    if (koordNotesState !== 'ready') {
      list.appendChild(el('p', 'koord-status-value', koordNotesState === 'loading' ? 'Indlæser…' : koordNotesMessage));
      return;
    }
    list.appendChild(koordBuildNoteGroup(column.key, '', column.empty));

    koordNoteArchives().forEach((archive) => {
      const notes = koordNotes.filter((note) => note.column === column.key && koordNoteGroup(note) === archive.folder);
      if (!notes.length) return;
      const key = `${column.key}:${archive.folder}`;
      const isOpen = koordNotesArchiveOpen.has(key);
      const section = el('div', 'koord-notes-archive');
      const toggle = el('button', 'site-collapse koord-notes-archive-toggle');
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', String(isOpen));
      toggle.appendChild(el('span', 'site-chevron', '▾'));
      toggle.appendChild(el('span', null, `${column.label} (${archive.name})`));
      toggle.appendChild(el('span', 'koord-notes-archive-count', String(notes.length)));
      toggle.addEventListener('click', () => {
        if (isOpen) koordNotesArchiveOpen.delete(key); else koordNotesArchiveOpen.add(key);
        renderKoordNotes();
      });
      section.appendChild(toggle);
      if (isOpen) {
        const body = el('div', 'koord-notes-archive-list');
        body.appendChild(koordBuildNoteGroup(column.key, archive.folder, null));
        section.appendChild(body);
      }
      list.appendChild(section);
    });
  });
}

// Rebuilds one note, keeping the caret where it was if a field in it had
// focus (a save's reply can re-render a note while someone is typing).
function koordRerenderNote(note) {
  const old = document.querySelector(`[data-note-key="${note._key}"]`);
  if (!old) return;
  const active = old.contains(document.activeElement) ? document.activeElement : null;
  let selector = null;
  if (active && active.matches('.koord-note-title, .koord-note-text')) selector = active.matches('.koord-note-title') ? '.koord-note-title' : '.koord-note-text';
  else if (active && active.matches('.koord-note-item-input')) selector = `[data-item-id="${active.closest('[data-item-id]').dataset.itemId}"] .koord-note-item-input`;
  const caret = selector ? [active.selectionStart, active.selectionEnd] : null;
  const fresh = koordBuildNote(note);
  old.replaceWith(fresh);
  const target = selector && fresh.querySelector(selector);
  if (target) {
    target.focus();
    target.setSelectionRange(caret[0], caret[1]);
  }
}

// A note only moves within its own revy's notes (either column); a drop
// between the current notes and a closed revy's section is ignored.
function koordDropNote(column, beforeNote, group) {
  const note = koordNoteDragItem;
  koordNoteDragItem = null;
  if (!note || note === beforeNote || koordNoteGroup(note) !== group) return;
  note.column = column;
  koordMoveDraftItem(koordNotes, note, beforeNote, renderKoordNotes);
  koordNoteChain(note, async () => {
    if (note._deleted || !note.id) return; // a draft is placed when it's created
    const result = await koordBudgetApi('koord_notes_move', { id: note.id, column, beforeId: koordNoteBeforeId(note) });
    if (!result.ok && result.message) siteShowToast(result.message);
  });
}

function koordAutoGrow(textarea) {
  textarea.style.height = 'auto';
  // scrollHeight leaves out the border, the height has to include it.
  const border = textarea.offsetHeight - textarea.clientHeight;
  textarea.style.height = `${textarea.scrollHeight + border}px`;
}

// The heights are measured, so they go stale when the lines break somewhere
// else: the window changes width (a phone is turned), or the font arrives.
function koordGrowNotes() {
  document.querySelectorAll('.koord-note textarea').forEach(koordAutoGrow);
}
window.addEventListener('resize', koordGrowNotes);
document.fonts.ready.then(koordGrowNotes);

function koordBuildNote(note) {
  const card = el('div', 'koord-note' + (note.color ? ` koord-note-${note.color}` : ''));
  card.dataset.noteKey = note._key;

  const head = el('div', 'koord-note-head');
  const handle = el('span', 'boss-manage-drag-handle koord-note-handle', '⠿');
  handle.title = 'Træk for at flytte';
  handle.draggable = true;
  handle.addEventListener('dragstart', (e) => {
    koordNoteDragItem = note;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', note._key);
    const ghost = koordMpGetDragImageEl();
    ghost.replaceChildren(el('div', 'koord-mp-drag-image-line', note.title.trim() || 'Uden titel'));
    e.dataTransfer.setDragImage(ghost, 12, 16);
  });
  handle.addEventListener('dragend', () => { koordNoteDragItem = null; });
  head.appendChild(handle);
  koordWireDropHighlight(card, () => koordDropNote(note.column, note, koordNoteGroup(note)));

  const collapsed = koordNoteIsCollapsed(note);
  card.classList.toggle('koord-note-collapsed', collapsed);
  const chevron = el('button', 'site-collapse site-collapse-icon koord-note-collapse');
  chevron.type = 'button';
  chevron.setAttribute('aria-expanded', String(!collapsed));
  chevron.setAttribute('aria-label', collapsed ? 'Fold ud' : 'Fold sammen');
  chevron.title = collapsed ? 'Fold ud' : 'Fold sammen';
  chevron.appendChild(el('span', 'site-chevron', '▾'));
  chevron.addEventListener('click', () => koordToggleNoteCollapsed(note));
  head.appendChild(chevron);

  const title = document.createElement('input');
  title.type = 'text';
  title.className = 'site-inline-field koord-note-title';
  title.value = note.title;
  title.placeholder = 'Titel';
  title.maxLength = 200;
  title.addEventListener('input', () => { note.title = title.value; });
  title.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const next = card.querySelector('.koord-note-text, .koord-note-item-input');
    if (next) next.focus();
  });
  head.appendChild(title);
  card.appendChild(head);
  // A text field saves when you leave it (never per keystroke). Blur rather
  // than change, so text typed before a re-render still gets saved; an
  // unchanged note sends nothing (koordNoteCommit compares with _saved).
  card.addEventListener('focusout', (e) => {
    if (e.target.matches('.koord-note-title, .koord-note-text, .koord-note-item-input')) koordNoteCommit(note);
  });
  if (collapsed) return card;

  if (note.kind === 'text') card.appendChild(koordBuildNoteText(note));
  else card.appendChild(koordBuildNoteList(note, koordNoteReorderKey === note._key));

  card.appendChild(koordBuildNoteTools(note));
  return card;
}

function koordBuildNoteText(note) {
  const text = document.createElement('textarea');
  text.className = 'site-inline-field koord-note-text';
  text.value = note.text;
  text.placeholder = 'Skriv en besked…';
  text.rows = 1;
  text.maxLength = 10000;
  text.addEventListener('input', () => { note.text = text.value; koordAutoGrow(text); });
  requestAnimationFrame(() => koordAutoGrow(text));
  return text;
}

// Every item in its own place (a ticked one is just crossed out), then a
// "+ Punkt" row that adds one at the end.
function koordBuildNoteList(note, reordering) {
  const wrap = el('div', 'koord-note-items');
  note.items.forEach((item) => wrap.appendChild(koordBuildNoteItem(note, item, reordering)));
  if (reordering) return wrap;

  const add = el('button', 'koord-note-add-item', '+ Punkt');
  add.type = 'button';
  add.addEventListener('click', () => {
    const item = { id: koordNoteItemId(), text: '', done: false };
    note.items.push(item);
    koordRerenderNote(note);
    koordFocusNoteItem(note, item);
  });
  wrap.appendChild(add);
  return wrap;
}

function koordFocusNoteItem(note, item, atEnd) {
  const input = document.querySelector(`[data-note-key="${note._key}"] [data-item-id="${item.id}"] .koord-note-item-input`);
  if (!input) return;
  input.focus();
  if (atEnd) input.setSelectionRange(input.value.length, input.value.length);
}

function koordBuildNoteItem(note, item, reordering) {
  const row = el('div', 'koord-note-item' + (item.done ? ' koord-note-item-done' : '') + (reordering ? ' koord-note-item-reordering' : ''));
  row.style.setProperty('--indent', String(item.indent || 0));
  row.dataset.itemId = item.id;
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.className = 'koord-note-check';
  box.checked = item.done;
  if (reordering) {
    // Rearrange mode (touch): the whole line drags, nothing in it reacts.
    box.disabled = true;
    box.tabIndex = -1;
    row.appendChild(box);
    const text = el('span', 'koord-note-item-text', item.text.trim() || 'Punkt');
    row.appendChild(text);
    row.addEventListener('pointerdown', (e) => koordNoteItemDragStart(note, item, row, e));
    return row;
  }
  // Holding the checkbox and moving drags the item; a plain click ticks it.
  box.addEventListener('pointerdown', (e) => koordNoteItemDragStart(note, item, row, e));
  box.setAttribute('aria-label', item.done ? 'Fjern flueben' : 'Sæt flueben');
  box.addEventListener('change', () => {
    item.done = box.checked;
    row.classList.toggle('koord-note-item-done', item.done);
    box.setAttribute('aria-label', item.done ? 'Fjern flueben' : 'Sæt flueben');
    koordNoteCommit(note);
  });
  row.appendChild(box);

  // A textarea so a long item wraps instead of being cut, but still one line
  // of text: Enter makes the next item, and pasted line breaks become spaces.
  const input = document.createElement('textarea');
  input.rows = 1;
  input.className = 'site-inline-field koord-note-item-input';
  input.value = item.text;
  input.maxLength = 500;
  input.placeholder = 'Punkt';
  input.addEventListener('input', () => {
    if (/[\r\n]/.test(input.value)) {
      const caret = input.value.slice(0, input.selectionStart).replace(/\s*[\r\n]+\s*/g, ' ').length;
      input.value = input.value.replace(/\s*[\r\n]+\s*/g, ' ');
      input.setSelectionRange(caret, caret);
    }
    item.text = input.value;
    koordAutoGrow(input);
  });
  requestAnimationFrame(() => koordAutoGrow(input));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const next = { id: koordNoteItemId(), text: '', done: false, indent: item.indent || 0 };
      note.items.splice(note.items.indexOf(item) + 1, 0, next);
      koordRerenderNote(note);
      koordFocusNoteItem(note, next);
      koordNoteCommit(note);
    } else if (e.key === 'Tab') {
      // Tab indents one more level (up to KOORD_NOTE_MAX_INDENT), Shift+Tab
      // one less; saved with the rest when the field loses focus.
      const current = item.indent || 0;
      const indent = Math.max(0, Math.min(KOORD_NOTE_MAX_INDENT, current + (e.shiftKey ? -1 : 1)));
      e.preventDefault(); // stay in the item, even at the first or last level
      if (indent === current) return;
      item.indent = indent;
      row.style.setProperty('--indent', String(indent));
      koordAutoGrow(input);
    } else if (e.key === 'Backspace' && input.value === '') {
      e.preventDefault();
      const prev = note.items[note.items.indexOf(item) - 1];
      note.items = note.items.filter((other) => other !== item);
      koordRerenderNote(note);
      if (prev) koordFocusNoteItem(note, prev, true);
      koordNoteCommit(note);
    }
  });
  row.appendChild(input);

  const remove = koordLokIconBtn('Fjern punkt', koordLokIcon('0 0 16 16', '12', '1.6', ['M4 4l8 8', 'M12 4l-8 8']));
  remove.classList.add('site-icon-btn-danger');
  remove.classList.add('koord-note-item-remove');
  remove.addEventListener('click', () => {
    note.items = note.items.filter((other) => other !== item);
    koordRerenderNote(note);
    koordNoteCommit(note);
  });
  row.appendChild(remove);
  return row;
}

// ── Checklist item reorder ─────────────────────────────────────
// Pointer events rather than native drag and drop: a native drag can't start
// from a checkbox in every browser and is unreliable on touch. On desktop a
// drag starts from the checkbox once the held pointer moves (a click still
// ticks it); in rearrange mode (touch) from anywhere on the line. The drop
// spot is picked by height within the note, so the whole list is the drop
// zone and below the last line means "last".
let koordNoteReorderKey = null; // _key of the note in rearrange mode, if any

function koordNoteItemDragStart(note, item, row, e) {
  if (e.button !== 0 || !e.isPrimary) return;
  const source = e.currentTarget;
  const startX = e.clientX;
  const startY = e.clientY;
  const ghost = koordMpGetDragImageEl();
  let dragging = false;
  let done = false;
  let marked = null;
  let beforeItem = null;

  const card = () => document.querySelector(`[data-note-key="${note._key}"]`);
  const mark = (rowEl, cls) => {
    if (marked) marked.el.classList.remove(marked.cls);
    marked = rowEl ? { el: rowEl, cls } : null;
    if (marked) rowEl.classList.add(cls);
  };
  const placeGhost = (ev) => {
    ghost.style.left = `${ev.clientX - 12}px`;
    ghost.style.top = `${ev.clientY - 16}px`;
  };
  const onMove = (ev) => {
    if (!dragging) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      dragging = true;
      ghost.replaceChildren(el('div', 'koord-mp-drag-image-line', item.text.trim() || 'Punkt'));
      ghost.classList.add('koord-drag-follow');
      row.classList.add('koord-note-item-dragging');
      document.body.classList.add('koord-note-item-drag-active');
    }
    ev.preventDefault();
    placeGhost(ev);
    const rows = card() ? [...card().querySelectorAll('.koord-note-item')] : [];
    const next = rows.find((r) => {
      const rect = r.getBoundingClientRect();
      return ev.clientY < rect.top + rect.height / 2;
    });
    beforeItem = next ? note.items.find((it) => it.id === next.dataset.itemId) || null : null;
    if (next) mark(next, 'koord-note-item-drop-before');
    else mark(rows[rows.length - 1], 'koord-note-item-drop-after');
  };
  const finish = (drop) => {
    if (done) return;
    done = true;
    source.removeEventListener('pointermove', onMove);
    source.removeEventListener('pointerup', onUp);
    source.removeEventListener('pointercancel', onCancel);
    source.removeEventListener('lostpointercapture', onCancel);
    document.removeEventListener('keydown', onKey, true);
    if (!dragging) return;
    // The click that ends a drag must not tick the checkbox.
    const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, true), 0);
    mark(null);
    ghost.classList.remove('koord-drag-follow');
    ghost.style.left = '';
    ghost.style.top = '';
    row.classList.remove('koord-note-item-dragging');
    document.body.classList.remove('koord-note-item-drag-active');
    if (!drop || note._deleted || !note.items.includes(item)) return;
    const idx = note.items.indexOf(item);
    if (beforeItem === item || (beforeItem === null && idx === note.items.length - 1)
      || (beforeItem && note.items.indexOf(beforeItem) === idx + 1)) return; // same spot
    koordMoveDraftItem(note.items, item, beforeItem, () => koordRerenderNote(note));
    koordNoteCommit(note);
  };
  const onUp = () => finish(true);
  const onCancel = () => finish(false);
  const onKey = (ev) => {
    if (ev.key !== 'Escape' || !dragging) return;
    ev.preventDefault();
    ev.stopPropagation();
    finish(false);
  };
  source.setPointerCapture(e.pointerId);
  source.addEventListener('pointermove', onMove);
  source.addEventListener('pointerup', onUp);
  source.addEventListener('pointercancel', onCancel);
  source.addEventListener('lostpointercapture', onCancel); // e.g. a save's reply re-rendered the note
  document.addEventListener('keydown', onKey, true);
}

function koordBuildNoteTools(note) {
  const tools = el('div', 'koord-note-tools');

  // Bottom left: copy to the top of this year's notes (asks first).
  const copyBtn = koordLokIconBtn('Kopier til toppen', koordLokIcon('0 0 16 16', '15', '1.3', [
    'M5.5 5.5h7v8h-7z', 'M3.5 10.5v-8h7',
  ]));
  copyBtn.classList.add('koord-note-copy');
  copyBtn.addEventListener('click', () => openCopyNoteConfirm(note));
  tools.appendChild(copyBtn);

  // Touch only (hidden by CSS where there's a mouse): rearrange mode, where
  // the checklist's lines drag; the check mark leaves it again.
  const reordering = koordNoteReorderKey === note._key;
  if (note.kind === 'list' && (note.items.length > 1 || reordering)) {
    const reorderBtn = koordLokIconBtn(reordering ? 'Færdig' : 'Flyt punkter', reordering
      ? koordLokIcon('0 0 16 16', '15', '1.6', ['M3 8.5l3 3 7-7'])
      : koordLokIcon('0 0 16 16', '15', '1.3', ['M5 13.5v-11', 'M2.5 5L5 2.5 7.5 5', 'M11 2.5v11', 'M8.5 11l2.5 2.5 2.5-2.5']));
    reorderBtn.classList.add('koord-note-reorder');
    if (reordering) reorderBtn.classList.add('koord-note-reorder-active');
    reorderBtn.addEventListener('click', () => {
      koordNoteReorderKey = reordering ? null : note._key;
      koordRerenderNote(note);
    });
    tools.appendChild(reorderBtn);
  }

  const colorBtn = koordLokIconBtn('Farve', koordLokIcon('0 0 16 16', '15', '1.3', [
    'M8 2a6 6 0 1 0 0 12c1 0 1.4-.6 1.4-1.3 0-.9-.7-1.2-.7-2 0-.7.6-1.2 1.3-1.2H11.5A2.5 2.5 0 0 0 14 7C14 4.2 11.3 2 8 2z',
    'M5 7.2h.01', 'M7 4.8h.01', 'M10 5h.01',
  ]));
  colorBtn.addEventListener('click', () => {
    siteToggleFieldPopup(colorBtn, () => {
      const pop = el('div', 'site-field-pop koord-note-color-pop');
      pop.setAttribute('role', 'radiogroup');
      pop.setAttribute('aria-label', 'Farve');
      KOORD_NOTE_COLORS.forEach((c) => {
        const sw = el('button', `koord-note-swatch koord-note-${c.key || 'none'}` + (c.key === note.color ? ' koord-note-swatch-selected' : ''));
        sw.type = 'button';
        sw.title = c.label;
        sw.setAttribute('role', 'radio');
        sw.setAttribute('aria-checked', String(c.key === note.color));
        sw.setAttribute('aria-label', c.label);
        sw.addEventListener('click', () => {
          siteCloseFieldPopup();
          if (c.key === note.color) return;
          note.color = c.key;
          koordRerenderNote(note);
          koordNoteCommit(note);
        });
        pop.appendChild(sw);
      });
      siteOpenFieldPopup(colorBtn, pop);
    });
  });
  tools.appendChild(colorBtn);

  const toList = note.kind === 'text';
  const kindBtn = koordLokIconBtn(toList ? 'Lav til tjekliste' : 'Lav til tekst', toList
    ? koordLokIcon('0 0 16 16', '15', '1.3', ['M2.5 3.5h2v2h-2z', 'M2.5 10.5h2v2h-2z', 'M7 4.5h6.5', 'M7 11.5h6.5'])
    : koordLokIcon('0 0 16 16', '15', '1.3', ['M2.5 4h11', 'M2.5 8h11', 'M2.5 12h7']));
  kindBtn.addEventListener('click', () => {
    if (toList) {
      note.items = note.text.split('\n').map((line) => line.trim()).filter(Boolean)
        .map((line) => ({ id: koordNoteItemId(), text: line.slice(0, 500), done: false }));
      if (!note.items.length) note.items.push({ id: koordNoteItemId(), text: '', done: false });
      note.text = '';
      note.kind = 'list';
    } else {
      note.text = note.items.map((item) => item.text).filter((line) => line.trim() !== '').join('\n');
      note.items = [];
      note.kind = 'text';
      if (koordNoteReorderKey === note._key) koordNoteReorderKey = null;
    }
    koordRerenderNote(note);
    koordNoteCommit(note);
  });
  tools.appendChild(kindBtn);

  const remove = koordLokIconBtn('Slet note', koordLokIcon('0 0 16 16', '13', '1.6', ['M4 4l8 8', 'M12 4l-8 8']));
  remove.classList.add('site-icon-btn-danger');
  remove.classList.add('koord-note-remove');
  remove.addEventListener('click', () => {
    if (koordNoteHasContent(note)) openRemoveNoteConfirm(note, () => koordDeleteNote(note));
    else koordDeleteNote(note);
  });
  tools.appendChild(remove);
  return tools;
}

function openRemoveNoteConfirm(note, onConfirm) {
  const { modal, form, actions, close } = siteOpenModalWithClose(`Slet "${note.title.trim() || 'Uden titel'}"?`);
  modal.classList.add('site-confirm-modal');
  form.appendChild(el('p', 'koord-arkiv-confirm-text', 'Noten slettes for alle koordinatorer.'));
  const confirmBtn = koordPillBtn('Slet', 'site-btn-danger');
  confirmBtn.addEventListener('click', () => { close(); onConfirm(); });
  actions.appendChild(confirmBtn);
}

function koordDeleteNote(note) {
  note._deleted = true;
  koordNotes = koordNotes.filter((n) => n !== note);
  renderKoordNotes();
  koordNoteChain(note, async () => {
    if (!note.id) return;
    const result = await koordBudgetApi('koord_notes_delete', { id: note.id });
    if (!result.ok && result.message) siteShowToast(result.message);
  });
}

function renderKoordinator(root) {
  root.textContent = '';
  renderKoordModeTabs(root);

  if (koordActiveTab === 'masterplan') renderMasterplanCard(root);
  else if (koordActiveTab === 'tjeklister') renderTjeklisterCard(root);
  else if (koordActiveTab === 'revyster') renderRevysterTab(root);
  else if (koordActiveTab === 'lokaler') renderLokalerTab(root);
  else renderArkiveringCard(root);
}

// ── Init ─────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('koordinator-root');
  if (!root) return;
  // The page gate (site.js) already hides <main> for below-admin visitors —
  // this is a defensive belt-and-braces check, same posture as budget.js.
  if (typeof siteHasLevel === 'function' && siteHasLevel('admin')) {
    renderKoordinator(root);
  }
});
