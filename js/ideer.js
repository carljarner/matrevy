'use strict';

// Idéer: Manus's idea board (revyst view). The "Manus" | "Idéer" toggle
// above the Manus Guide swaps the upload pool's columns for a board of short
// texts that every revyst can add to, edit and delete. An idea is a text and
// an optional sender, nothing else.
//
// One board for the whole site, not per revy: Afslut revyen leaves it alone,
// so ideas that weren't used are still there for the next revy. Private store
// on the server (ideer_read/_save/_delete, IDEER_DATA_DIR). Every write is one
// idea, and a save names the version it was built on (`rev`), so nobody
// replaces somebody else's edit without seeing it.
//
// Boss/admin don't see the pool (manus.js's renderPoolLayoutVisibility) and
// therefore not the board either, unless they view the site as a revyst.
// Uses manusApi() from manus.js, so it is loaded after it.

// ── State ────────────────────────────────────────────────────
const IDEER_VIEW_KEY = 'matrevy-manus-view';
const IDEER_MAX_CHARS = 5000; // ↔ ideer_max_chars() in update-data.php
const IDEER_MIN_COL = 230;    // px, the narrowest a card gets

let ideerView = 'manus';      // 'manus' | 'ideer'
let ideerIdeas = null;        // newest first; null = not read yet
let ideerLoadError = '';      // why the first read failed
let ideerChangeGen = 0;       // bumped by every write, so a read that raced one is dropped
let ideerColumns = 0;         // how many columns the board is drawn with
let ideerModalIsDirty = null; // () => boolean while the editor is open

function ideerEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function ideerBtn(className, label, onClick) {
  const btn = ideerEl('button', className, label);
  btn.type = 'button';
  btn.addEventListener('click', onClick);
  return btn;
}

// ── Reading ──────────────────────────────────────────────────
// Read every time the board is chosen and when the tab comes back into view,
// so people see each other's ideas. A failed refresh keeps what is shown.
async function ideerLoad() {
  const gen = ideerChangeGen;
  if (ideerIdeas === null) { ideerLoadError = ''; ideerRender(); }
  const result = await manusApi('ideer_read', {}, { prompt: false });
  if (gen !== ideerChangeGen) return;
  if (!result.ok) {
    if (ideerIdeas !== null) return;
    ideerLoadError = result.message || 'Idéerne kunne ikke hentes.';
    ideerRender();
    return;
  }
  const next = Array.isArray(result.data.ideas) ? result.data.ideas : [];
  if (ideerIdeas !== null && JSON.stringify(next) === JSON.stringify(ideerIdeas)) return;
  ideerIdeas = next;
  ideerRender();
}

// One idea as the server now has it (null = it is gone).
function ideerApply(id, idea) {
  ideerChangeGen++;
  const list = ideerIdeas || [];
  if (!idea) ideerIdeas = list.filter((i) => i.id !== id);
  else if (list.some((i) => i.id === id)) ideerIdeas = list.map((i) => (i.id === id ? idea : i));
  else ideerIdeas = [idea, ...list];
  ideerRender();
}

// ── The board ────────────────────────────────────────────────
// The space between columns, and between the cards in one (ideer.css).
function ideerGap(board) {
  return parseFloat(getComputedStyle(board).columnGap) || 0;
}

function ideerColumnCount(board) {
  const gap = ideerGap(board);
  return Math.max(1, Math.floor((board.clientWidth + gap) / (IDEER_MIN_COL + gap)));
}

function ideerBuildCard(idea) {
  const card = ideerBtn('ideer-card', null, () => openIdeerModal(idea));
  card.title = 'Rediger idé';
  card.appendChild(ideerEl('span', 'ideer-card-text', idea.text));
  if (idea.afsender) card.appendChild(ideerEl('span', 'ideer-card-sender', idea.afsender));
  return card;
}

// Cards have different heights, so each goes into the column that is the
// shortest so far. They are all measured in the first column, which is as
// wide as the others, before any is moved: one layout pass instead of one
// per card.
function ideerRender() {
  const board = document.getElementById('ideer-board');
  if (ideerView !== 'ideer') return;
  board.replaceChildren();

  if (ideerIdeas === null) {
    board.appendChild(ideerEl('p', 'ideer-message', ideerLoadError || 'Henter...'));
    if (ideerLoadError) board.lastChild.appendChild(ideerBtn('btn-small', 'Prøv igen', ideerLoad));
    return;
  }

  ideerColumns = ideerColumnCount(board);
  const cols = Array.from({ length: ideerColumns }, () => ideerEl('div', 'ideer-col'));
  board.append(...cols);

  const add = ideerBtn('ideer-add', null, () => openIdeerModal(null));
  const plus = ideerEl('span', 'ideer-add-plus', '+');
  plus.setAttribute('aria-hidden', 'true');
  add.append(plus, 'Ny idé');
  cols[0].appendChild(add);
  if (!ideerIdeas.length) {
    cols[0].appendChild(ideerEl('p', 'site-empty', 'Ingen idéer endnu.'));
    return;
  }

  const cards = ideerIdeas.map(ideerBuildCard);
  cols[0].append(...cards);
  const gap = ideerGap(board);
  const cardHeights = cards.map((card) => card.offsetHeight + gap);
  const colHeights = cols.map((col, i) => (i === 0 ? add.offsetHeight + gap : 0));
  cards.forEach((card, i) => {
    const target = colHeights.indexOf(Math.min(...colHeights));
    cols[target].appendChild(card);
    colHeights[target] += cardHeights[i];
  });
}

// ── Add, edit, delete ────────────────────────────────────────
function ideerErrorMessage(result) {
  const code = result.data && result.data.error;
  if (code === 'too_many_ideas') return 'Der er ikke plads til flere idéer. Slet nogle af de gamle først.';
  return result.message || 'Log ind for at gemme idéer.';
}

// `idea` null = a new one.
function openIdeerModal(idea) {
  let saved = idea;       // the idea as last seen on the server; null = Gem creates one
  let busy = false;       // a save or deletion is on its way
  let closeConfirm = null; // the question stacked on top, if any

  const { modal, form, error, actions, close } = siteOpenModalWithClose(idea ? 'Rediger idé' : 'Ny idé', {
    beforeClose() {
      if (closeConfirm) { closeConfirm(); return false; }
      if (busy) return false;
      if (!isDirty()) return true;
      confirmUnsaved();
      return false;
    },
    onClose() {
      ideerModalIsDirty = null;
      if (closeConfirm) closeConfirm();
    },
  });
  modal.classList.add('ideer-modal');
  actions.classList.add('ideer-modal-actions');

  const textInput = document.createElement('textarea');
  textInput.rows = 9;
  textInput.maxLength = IDEER_MAX_CHARS;
  textInput.value = idea ? idea.text : '';
  form.appendChild(siteEditField('Idé', textInput));

  const senderInput = document.createElement('input');
  senderInput.type = 'text';
  senderInput.maxLength = 100;
  senderInput.value = idea ? idea.afsender : '';
  form.appendChild(siteEditField('Afsender (valgfrit)', senderInput));

  // Somebody else's version, when both changed the same idea.
  const theirs = ideerEl('div', 'ideer-theirs');
  theirs.style.display = 'none';
  form.appendChild(theirs);

  function isDirty() {
    return textInput.value.trim() !== (saved ? saved.text : '')
      || senderInput.value.trim() !== (saved ? saved.afsender : '');
  }
  ideerModalIsDirty = isDirty;

  function setBusy(next) {
    busy = next;
    for (const btn of actions.children) btn.disabled = next;
  }

  async function save() {
    if (busy) return;
    const text = textInput.value.trim();
    if (!text) { error.textContent = 'Skriv en idé.'; textInput.focus(); return; }
    if (saved && !isDirty()) { close(); return; }
    setBusy(true);
    error.textContent = '';
    theirs.style.display = 'none';
    const payload = { text, afsender: senderInput.value.trim() };
    if (saved) Object.assign(payload, { id: saved.id, rev: saved.rev });
    const result = await manusApi('ideer_save', payload, { prompt: false });
    setBusy(false);
    if (result.ok) {
      ideerApply(result.data.idea.id, result.data.idea);
      close();
      siteShowToast('Idé gemt');
    } else if (saved && result.status === 409 && result.data && result.data.idea) {
      // The next Gem is built on their version, so it replaces it.
      saved = result.data.idea;
      ideerApply(saved.id, saved);
      theirs.replaceChildren(ideerEl('p', 'ideer-card-text', saved.text));
      if (saved.afsender) theirs.appendChild(ideerEl('p', 'ideer-card-sender', saved.afsender));
      theirs.style.display = '';
      error.textContent = 'En anden har ændret idéen imens. Deres version står herover. Tryk Gem igen for at erstatte den med din.';
    } else if (saved && result.status === 404) {
      ideerApply(saved.id, null);
      saved = null;
      deleteBtn.remove();
      error.textContent = 'En anden har slettet idéen imens. Tryk Gem igen for at lægge den op på ny.';
    } else {
      error.textContent = ideerErrorMessage(result);
    }
  }

  async function remove() {
    setBusy(true);
    error.textContent = '';
    const result = await manusApi('ideer_delete', { id: saved.id }, { prompt: false });
    setBusy(false);
    if (!result.ok) { error.textContent = ideerErrorMessage(result); return; }
    ideerApply(saved.id, null);
    close();
    siteShowToast('Idé slettet');
  }

  // A one-line question on top of the editor. Escape and a click beside it
  // go back to the editor (beforeClose above).
  function ask(question, sub, buttons) {
    const confirm = siteOpenEditModal('', { onClose() { closeConfirm = null; } });
    closeConfirm = confirm.close;
    confirm.modal.classList.add('site-confirm-modal');
    confirm.modal.querySelector('h2').remove();
    confirm.form.appendChild(ideerEl('p', 'site-confirm-text', question));
    if (sub) confirm.form.appendChild(ideerEl('p', 'site-confirm-sub', sub));
    for (const [className, label, action] of buttons) {
      confirm.actions.appendChild(ideerBtn(className, label, () => { confirm.close(); if (action) action(); }));
    }
  }

  function confirmUnsaved() {
    ask('Vil du gemme idéen, før vinduet lukkes?', '', [
      ['site-btn-danger', 'Kassér', close],
      ['site-btn-warm', 'Annuller', null],
      ['site-btn-success', 'Gem', save],
    ]);
  }

  const deleteBtn = ideerBtn('site-btn-danger', 'Slet', () => {
    ask('Slet idéen?', 'Den bliver slettet for alle.', [
      ['site-btn-warm', 'Annuller', null],
      ['site-btn-danger', 'Slet', remove],
    ]);
  });
  if (idea) actions.appendChild(deleteBtn);
  actions.appendChild(ideerBtn('site-btn-success', 'Gem', save));

  textInput.focus();
}

// ── The toggle ───────────────────────────────────────────────
function ideerSetView(view) {
  ideerView = view;
  for (const btn of document.querySelectorAll('#ideer-toggle > button')) {
    const active = btn.dataset.view === view;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  document.getElementById('manus-columns').style.display = view === 'ideer' ? 'none' : '';
  document.getElementById('ideer-board').style.display = view === 'ideer' ? '' : 'none';
  if (view !== 'ideer') return;
  ideerRender();
  ideerLoad();
}

// ── Init ─────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  if (!siteHasLevel('revyst') || siteHasLevel('boss')) return;

  for (const btn of document.querySelectorAll('#ideer-toggle > button')) {
    btn.addEventListener('click', () => {
      if (btn.dataset.view === ideerView) return;
      try { localStorage.setItem(IDEER_VIEW_KEY, btn.dataset.view); } catch (e) { /* per-browser convenience only */ }
      ideerSetView(btn.dataset.view);
    });
  }
  let stored = null;
  try { stored = localStorage.getItem(IDEER_VIEW_KEY); } catch (e) { /* ignore */ }
  if (stored === 'ideer') ideerSetView('ideer');

  new ResizeObserver(() => {
    const board = document.getElementById('ideer-board');
    if (ideerView === 'ideer' && ideerIdeas && ideerColumnCount(board) !== ideerColumns) ideerRender();
  }).observe(document.getElementById('ideer-board'));

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && ideerView === 'ideer') ideerLoad();
  });

  const hasUnsaved = () => !!ideerModalIsDirty && ideerModalIsDirty();
  window.addEventListener('beforeunload', (e) => {
    if (hasUnsaved()) { e.preventDefault(); e.returnValue = ''; }
  });
  siteRegisterUnsavedCheck(hasUnsaved);
});
