/* =========================================================
   Matematikrevyen – Ninjaplan (the first tab of ninjas.html)

   Replaces the yearly ninjaplan document: per scene its cue and tæppe, a
   stage drawing, and who carries what in (Rekvisit ind) and out (Rekvisit
   ud); per act who is on tæppevagt and brandvagt. Three views:
   - Plan: the document itself, one box per scene.
   - Overblik: everyone against every scene.
   - Person: one person's way through the show.

   It is made once the roles are cast, so the point of the page is showing
   who is free. ninjasPlanStatus() is the one place that decides it, and
   everything (the name picker, "Hvem er fri?", the warnings, Overblik)
   reads it:
   - Carrying in needs you off the stage in the scene before, carrying out
     in the scene after. Being in the scene itself is fine.
   - Only a scene directly next to this one counts. A video, a band jingle,
     an extra row or the end of an act in between gives you time.
   - On tæppevagt or brandvagt you are busy for the whole shift.

   Each view can be downloaded as a PDF (ninjaplan-pdf.js), built with the
   same functions as the page.

   Loaded before ninjas.js, which owns the document (ninjasDoc), the rows
   (ninjasBuildGroups), the tabs and the edit mode, and starts the page. So
   only functions and constants here, nothing that runs at load.

   Live writes, one row per request. Each scene has a queue, so its changes
   are saved in order (ninjasPlanChange).
   ========================================================= */

'use strict';

const NINJAS_PLAN_VIEWS = [
  { key: 'plan', label: 'Plan' },
  { key: 'overblik', label: 'Overblik' },
  { key: 'person', label: 'Person' },
];
const NINJAS_PLAN_VIEW_KEY = 'matrevy-ninjas-plan-view';
const NINJAS_PLAN_PERSON_KEY = 'matrevy-ninjas-plan-person';
const NINJAS_PLAN_LISTS = { ind: 'Rekvisit ind', ud: 'Rekvisit ud' };
const NINJAS_PLAN_VAGTER = { taeppe: 'Tæppevagt', brand: 'Brandvagt' };
// Can stand on a prop like a name, but aren't one person. "Dansere" is
// everyone dancing in the scene (ninjasPlanIsOn).
const NINJAS_PLAN_CROWDS = ['Band', 'Dansere'];
// Acts that start on a new page in the PDF, as in the old document.
const NINJAS_PLAN_BREAK_ACTS = ['2', '3'];

function ninjasPlanStored(key) {
  try { return localStorage.getItem(key) || ''; } catch (e) { return ''; }
}
function ninjasPlanStore(key, value) {
  try { localStorage.setItem(key, value); } catch (e) { /* ignore */ }
}

let ninjasPlanView = NINJAS_PLAN_VIEWS.some((v) => v.key === ninjasPlanStored(NINJAS_PLAN_VIEW_KEY))
  ? ninjasPlanStored(NINJAS_PLAN_VIEW_KEY) : 'plan';
let ninjasPlanPerson = ninjasPlanStored(NINJAS_PLAN_PERSON_KEY);
let ninjasPlanModel = null; // rebuilt on every render, see ninjasPlanBuildModel()
let ninjasPlanDrag = null; // {rowKey, list, id}
const ninjasPlanOpenPanels = new Set(); // scenes whose "Hvem er fri?" is open
const ninjasPlanUnsent = new Set(); // ids of new rows the server doesn't have (nothing in them yet)

function ninjasPlanIsEditing() {
  return ninjasPlanView === 'plan' && ninjasIsEditing();
}

// Same shape as ninjas_id() on the server.
function ninjasNewId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
}

// ── People, neighbours, shifts ───────────────────────────────
// A roster entry like "Skuespiller" or "Danser 2" stands in for a role
// nobody is cast in yet. Duplicated verbatim from js/manus.js (also in
// js/schedule.js, js/koordinator.js and scripts/generate-pdfs.js).
const CAST_PLACEHOLDER_RE = /^(skuespiller|danser|sanger|rapper|revyst|statist|statister|ninja|kor|korsanger|tba|nn|\?+)(\s*\d+)?$/i;
function castIsPlaceholder(entry) {
  if (!entry) return false;
  if (typeof entry.placeholder === 'boolean') return entry.placeholder;
  return CAST_PLACEHOLDER_RE.test(String(entry.name || '').trim());
}

// What every view needs to know about the show:
//   scenes: key → {row, group, prev, next}; prev/next = {row, gap} of the
//           nearest scene in the act (gap = the title of what is in between)
//   people: lowercased name → {name, kind}; kind 'cast' is on stage at some
//           point, 'other' isn't (instruktører, helpers added by name)
function ninjasPlanBuildModel(groups) {
  const scenes = new Map();
  for (const group of groups) {
    group.all.forEach((row, i) => {
      if (row.media) return;
      const near = (step) => {
        let gap = '';
        for (let j = i + step; j >= 0 && j < group.all.length; j += step) {
          const other = group.all[j];
          if (!other.media && !other.extra) return { row: other, gap };
          gap = gap || other.title;
        }
        return null; // the act starts or ends here
      };
      scenes.set(row.key, { row, group, prev: near(-1), next: near(1) });
    });
  }

  const people = new Map();
  const placeholders = new Set(ninjasRoster().filter(castIsPlaceholder).map((c) => ninjasNorm(c.name)));
  const crowds = new Set(NINJAS_PLAN_CROWDS.map(ninjasNorm));
  const add = (name, kind) => {
    const norm = ninjasNorm(name);
    if (!norm || crowds.has(norm) || placeholders.has(norm) || CAST_PLACEHOLDER_RE.test(norm)) return;
    const known = people.get(norm);
    if (!known) people.set(norm, { name: name.trim(), kind });
    else if (kind === 'cast') known.kind = 'cast';
  };
  for (const { row } of scenes.values()) for (const { name } of row.onStage.values()) add(name, 'cast');
  for (const { row } of scenes.values()) for (const name of row.cast) add(name, 'other');
  for (const entry of ninjasRoster()) if (entry && entry.name) add(entry.name, 'other');
  for (const { item } of ninjasPlanItems(scenes.keys())) for (const name of item.people) add(name, 'other');
  for (const vagt of ninjasDoc.vagter) add(vagt.name, 'other');
  return { groups, scenes, people };
}

function ninjasPlanScene(rowKey) {
  const scene = ninjasDoc.plan[rowKey];
  return scene && Array.isArray(scene.ind) ? scene : { ind: [], ud: [], stage: [] };
}

// Every row of the given scenes: {rowKey, list, item, number}.
function* ninjasPlanItems(rowKeys) {
  for (const rowKey of rowKeys) {
    const scene = ninjasPlanScene(rowKey);
    for (const list of Object.keys(NINJAS_PLAN_LISTS)) {
      for (const [i, item] of scene[list].entries()) yield { rowKey, list, item, number: i + 1 };
    }
  }
}

// Is this person on that row? By name, or as one of the scene's "Dansere".
function ninjasPlanIsOn(item, name, rowKey) {
  const norm = ninjasNorm(name);
  if (item.people.some((p) => ninjasNorm(p) === norm)) return true;
  if (!item.people.some((p) => ninjasNorm(p) === 'dansere')) return false;
  const info = ninjasPlanModel.scenes.get(rowKey);
  const onStage = info && info.row.onStage.get(norm);
  return !!onStage && onStage.roles.includes('Dans');
}

// Does this person carry anything, or have a shift?
function ninjasPlanHasJob(name) {
  const norm = ninjasNorm(name);
  if (ninjasDoc.vagter.some((v) => ninjasNorm(v.name) === norm)) return true;
  for (const { rowKey, item } of ninjasPlanItems(ninjasPlanModel.scenes.keys())) {
    if (ninjasPlanIsOn(item, name, rowKey)) return true;
  }
  return false;
}

// What a shift covers, both ends included, with the videos and band songs in
// between. An end that is no longer in the act (moved or removed in Manus)
// counts as the act's own end.
function ninjasPlanVagtRows(vagt) {
  const group = ninjasPlanModel.groups.find((g) => g.act === vagt.act);
  if (!group) return [];
  const at = (key) => (key ? group.all.findIndex((r) => r.key === key) : -1);
  const to = at(vagt.toKey);
  return group.all.slice(Math.max(0, at(vagt.fromKey)), to === -1 ? undefined : to + 1);
}

function ninjasPlanVagtScenes(vagt) {
  return ninjasPlanVagtRows(vagt).filter((r) => !r.media);
}

function ninjasPlanVagtRange(vagt) {
  if (!vagt.fromKey && !vagt.toKey) return '';
  const group = ninjasPlanModel.groups.find((g) => g.act === vagt.act);
  const title = (key, whole) => {
    if (!key) return whole;
    const row = group && group.rows.find((r) => r.key === key);
    return row ? row.title : 'ukendt scene';
  };
  const from = title(vagt.fromKey, 'aktens start');
  const to = title(vagt.toKey, 'aktens slut');
  // An arrow, as titles have "til" in them ("Lucky Lukes til Analyse 0 Eksamen").
  return from === to ? from : `${from} → ${to}`;
}

// {before, now, after: 'on' | 'gap' | 'free', vagt, roles}. 'gap' = on stage
// there, but with something in between.
function ninjasPlanStatus(name, rowKey, ignoreVagtId) {
  const { row, prev, next } = ninjasPlanModel.scenes.get(rowKey);
  const norm = ninjasNorm(name);
  const near = (n) => (!n || !n.row.onStage.has(norm) ? 'free' : n.gap ? 'gap' : 'on');
  const vagt = ninjasDoc.vagter.find((v) => v.id !== ignoreVagtId && ninjasNorm(v.name) === norm
    && ninjasPlanVagtScenes(v).some((r) => r.key === rowKey));
  const onStage = row.onStage.get(norm);
  return {
    before: near(prev), now: onStage ? 'on' : 'free', after: near(next),
    vagt: vagt ? vagt.type : '', roles: onStage ? onStage.roles : [],
  };
}

// Why this person can't carry in/out here, or ''.
function ninjasPlanClash(name, rowKey, list) {
  const { prev, next } = ninjasPlanModel.scenes.get(rowKey);
  const status = ninjasPlanStatus(name, rowKey);
  if (status.vagt) return `${name} er på ${NINJAS_PLAN_VAGTER[status.vagt].toLowerCase()} her.`;
  if (list === 'ind' && status.before === 'on') return `${name} er med i ${prev.row.title} lige før.`;
  if (list === 'ud' && status.after === 'on') return `${name} er med i ${next.row.title} lige efter.`;
  return '';
}

const ninjasPlanByName = (a, b) => a.localeCompare(b, 'da');

// ── Saving ───────────────────────────────────────────────────
// folder|rowKey → {chain, waiting, scene, server}: scene = what is on screen,
// server = the last version the server has confirmed (to go back to).
const ninjasPlanQueues = new Map();
const ninjasPlanVersions = new Map(); // folder|rowKey → counts its changes

function ninjasPlanIsSaving() {
  return ninjasPlanQueues.size > 0;
}

const ninjasPlanCopy = (scene) => JSON.parse(JSON.stringify(scene));

// A whole document from the server doesn't undo changes still on their way.
function ninjasPlanKeepUnsaved(plan) {
  for (const [id, queue] of ninjasPlanQueues) {
    const [folder, rowKey] = id.split('|');
    if (folder === ninjasFolder) plan[rowKey] = queue.scene;
  }
  return plan;
}

// Changes one scene: `change(scene)` edits the page's own copy right away and
// returns what to send. Resolves to the server's answer. `quiet`: the caller
// shows its own error (the drawing's modal, which stays open). `onFail` runs
// before the page goes back to the server's version.
function ninjasPlanChange(rowKey, action, change, { quiet = false, onFail = null } = {}) {
  const folder = ninjasFolder; // the revy it was made in, even if switched meanwhile
  const id = `${folder}|${rowKey}`;
  let queue = ninjasPlanQueues.get(id);
  if (!queue) {
    const scene = ninjasPlanScene(rowKey);
    queue = { chain: Promise.resolve(), waiting: 0, scene, server: ninjasPlanCopy(ninjasPlanWithoutUnsent(scene)) };
    ninjasPlanQueues.set(id, queue);
  }
  ninjasDoc.plan[rowKey] = queue.scene;
  const body = change(queue.scene);
  ninjasPlanVersions.set(id, (ninjasPlanVersions.get(id) || 0) + 1);
  queue.waiting++;
  const run = queue.chain.then(async () => {
    const result = await ninjasApi(action, { rowKey, ...body }, folder);
    queue.waiting--;
    if (result.ok) queue.server = result.data.scene;
    else if (onFail) onFail();
    if (!result.ok && !quiet && result.message) siteShowToast(result.message);
    if (queue.waiting) return result;
    ninjasPlanQueues.delete(id);
    if (!result.ok && (result.status === 404 || result.status === 409) && folder === ninjasFolder && !quiet) {
      ninjasLoad();
    } else {
      ninjasPlanAdopt(folder, rowKey, queue.server, ninjasPlanVersions.get(id));
    }
    return result;
  });
  queue.chain = run;
  return run;
}

function ninjasPlanWithoutUnsent(scene) {
  const saved = (rows) => rows.filter((r) => !ninjasPlanUnsent.has(r.id));
  return { ind: saved(scene.ind), ud: saved(scene.ud), stage: scene.stage };
}

// Takes over the server's version of a scene, which can hold someone else's
// changes too. Usually it is what is already on screen, and nothing is
// redrawn. While somebody is typing or picking in the box it waits.
function ninjasPlanAdopt(folder, rowKey, server, version) {
  const id = `${folder}|${rowKey}`;
  if (folder !== ninjasFolder || !ninjasDoc || ninjasPlanVersions.get(id) !== version) return;
  const local = ninjasPlanScene(rowKey);
  if (ninjasPlanSignature(ninjasPlanWithoutUnsent(local)) === ninjasPlanSignature(server)) return;
  if (ninjasPlanBoxBusy(rowKey)) {
    setTimeout(() => ninjasPlanAdopt(folder, rowKey, server, version), 400);
    return;
  }
  const next = ninjasPlanCopy(server);
  for (const list of Object.keys(NINJAS_PLAN_LISTS)) next[list].push(...local[list].filter((r) => ninjasPlanUnsent.has(r.id)));
  ninjasDoc.plan[rowKey] = next;
  ninjasPlanRedrawBox(rowKey);
}

function ninjasPlanSignature(scene) {
  const rows = (list) => list.map((r) => [r.id, r.name, r.people, r.note]);
  return JSON.stringify([rows(scene.ind), rows(scene.ud), scene.stage]);
}

function ninjasPlanBox(rowKey) {
  return document.querySelector(`.ninjaplan-box[data-key="${CSS.escape(rowKey)}"]`);
}

function ninjasPlanBoxBusy(rowKey) {
  const box = ninjasPlanBox(rowKey);
  if (!box) return false;
  const active = document.activeElement;
  return (box.contains(active) && active.matches('input, textarea'))
    || (siteFieldPopupAnchor && box.contains(siteFieldPopupAnchor))
    || (ninjasPlanDrag && ninjasPlanDrag.rowKey === rowKey);
}

function ninjasPlanRedrawBox(rowKey) {
  const old = ninjasPlanBox(rowKey);
  const info = ninjasPlanModel && ninjasPlanModel.scenes.get(rowKey);
  if (!old || !info) return;
  const box = ninjasPlanBuildBox(info.row);
  old.replaceWith(box);
  for (const ta of box.querySelectorAll('.ninjas-autogrow')) ninjasAutogrow(ta);
}

// Writes some fields of one row; a new row is made on its first content.
function ninjasPlanSaveItem(rowKey, list, id, fields) {
  const item = ninjasPlanScene(rowKey)[list].find((r) => r.id === id);
  if (!item || Object.keys(fields).every((k) => JSON.stringify(item[k]) === JSON.stringify(fields[k]))) return;
  const isNew = ninjasPlanUnsent.has(id);
  ninjasPlanChange(rowKey, 'ninjas_plan_upsert_row', (scene) => {
    Object.assign(scene[list].find((r) => r.id === id), fields);
    if (!isNew) return { list, row: { id, ...fields } };
    ninjasPlanUnsent.delete(id);
    const before = scene[list].slice(0, scene[list].findIndex((r) => r.id === id)).filter((r) => !ninjasPlanUnsent.has(r.id)).pop();
    return { list, row: { ...item }, create: true, afterId: before ? before.id : null };
    // A new row that couldn't be saved stays on the page; the next change to
    // it tries again.
  }, { onFail: () => { if (isNew) ninjasPlanUnsent.add(id); } });
  ninjasPlanRefreshBox(rowKey);
}

function ninjasPlanAddItem(rowKey, list) {
  const item = { id: ninjasNewId(), name: '', people: [], note: '' };
  const scene = ninjasPlanScene(rowKey);
  scene[list].push(item);
  ninjasDoc.plan[rowKey] = scene;
  ninjasPlanUnsent.add(item.id);
  ninjasPlanRedrawBox(rowKey);
  ninjasPlanFocusItem(rowKey, item.id);
}

function ninjasPlanFocusItem(rowKey, id) {
  const box = ninjasPlanBox(rowKey);
  const input = box && box.querySelector(`[data-item="${id}"] .ninjaplan-item-name`);
  if (input) input.focus();
}

function ninjasPlanDeleteItem(rowKey, list, item) {
  const drop = (scene) => { scene[list] = scene[list].filter((r) => r.id !== item.id); };
  if (ninjasPlanUnsent.delete(item.id)) {
    drop(ninjasPlanScene(rowKey));
    ninjasPlanRedrawBox(rowKey);
    return;
  }
  const remove = async () => {
    ninjasPlanChange(rowKey, 'ninjas_plan_delete_row', (scene) => {
      drop(scene);
      // As the server does: a figure that only stood for this row goes too.
      scene.stage = scene.stage.map((o) => (o.itemIds && o.itemIds.includes(item.id)
        ? { ...o, itemIds: o.itemIds.filter((id) => id !== item.id), orphan: o.itemIds.length === 1 && !o.text } : o))
        .filter((o) => { const keep = !o.orphan; delete o.orphan; return keep; });
      return { list, id: item.id };
    });
    ninjasPlanRedrawBox(rowKey);
    return true;
  };
  if (!item.name && !item.people.length && !item.note) { remove(); return; }
  ninjasConfirm(`Slet "${item.name || 'rækken'}"?`, `Fjernes fra ${NINJAS_PLAN_LISTS[list]}.`, 'Slet', remove);
}

// ── The card ─────────────────────────────────────────────────
function ninjasBuildPlanCard(groups) {
  ninjasPlanModel = ninjasPlanBuildModel(groups);
  // Person is always somebody's page. The remembered name may not be in this revy.
  if (ninjasPlanView === 'person' && !ninjasPlanPersonName()) ninjasPlanView = 'plan';
  const card = el('section', `card ninjas-sheet-card ninjaplan-card ninjaplan-view-${ninjasPlanView}`);
  const head = el('div', 'ninjas-card-head ninjaplan-head');
  head.appendChild(el('h2', null, 'Ninjaplan'));
  const views = el('div', 'site-segmented ninjaplan-views');
  for (const view of NINJAS_PLAN_VIEWS) {
    const btn = el('button', view.key === ninjasPlanView ? 'active' : '', view.label);
    btn.type = 'button';
    if (view.key === 'person') {
      btn.setAttribute('aria-haspopup', 'true');
      btn.addEventListener('click', () => ninjasPlanOpenPersonMenu(btn));
    } else {
      btn.addEventListener('click', () => { if (view.key !== ninjasPlanView) ninjasPlanShow(view.key); });
    }
    views.appendChild(btn);
  }
  const actions = el('div', 'ninjaplan-actions');
  actions.appendChild(ninjasPlanDownloadBtn());
  head.appendChild(actions);
  if (ninjasPlanView === 'plan' && ninjasCanEdit()) {
    const toggle = siteEditToggle(ninjasPlanIsEditing(), () => ninjasPlanKeepPlace(ninjasToggleEditing),
      { editLabel: 'Rediger Ninjaplan', doneLabel: 'Færdig' });
    actions.appendChild(toggle);
  }
  card.append(head, views); // on one line when there is room, see the CSS
  if (ninjasPlanView === 'overblik') ninjasPlanBuildOverview(card);
  else if (ninjasPlanView === 'person') ninjasPlanBuildPerson(card, ninjasPlanPersonName());
  else ninjasPlanBuildPlan(card);
  return card;
}

// Downloads the view on screen.
function ninjasPlanDownloadBtn() {
  const btn = el('button', 'site-icon-btn');
  btn.type = 'button';
  btn.title = 'Download som PDF';
  btn.setAttribute('aria-label', 'Download som PDF');
  btn.appendChild(ninjasPlanDownloadIcon());
  btn.addEventListener('click', () => {
    if (ninjasPlanView === 'plan') ninjasPdfDownload(btn, 'plan', 'Ninjaplan');
    else if (ninjasPlanView === 'overblik') ninjasPdfDownload(btn, 'overblik', 'Ninja_overblik');
    else {
      const name = ninjasPlanPersonName();
      ninjasPdfDownload(btn, 'person', `Ninja_${name.replace(/\s+/g, '_').replace(/\.$/, '')}`, [name]); // "Louise C." → Ninja_Louise_C
    }
  });
  return btn;
}

// Arrow into a tray, like band.js's bandDownloadIcon but in siteIcon's 16 units.
function ninjasPlanDownloadIcon() {
  return siteIcon('16', '1.4', ['M8 2.7V10', 'M4.7 6.7L8 10l3.3-3.3', 'M3.3 13.3h9.4']);
}

function ninjasPlanShow(view) {
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  siteCloseFieldPopup();
  ninjasPlanView = view;
  ninjasPlanStore(NINJAS_PLAN_VIEW_KEY, view);
  ninjasRender();
}

// Reading and editing have different heights: after the switch, the scene
// that was at the top of the screen is put back there. (Not at the top of the
// page, where nothing has been scrolled past.)
function ninjasPlanKeepPlace(render) {
  const headBottom = () => document.querySelector('.ninjaplan-head').getBoundingClientRect().bottom;
  const top = headBottom();
  const act = document.querySelector('.ninjaplan-act');
  const box = act && act.getBoundingClientRect().top < top
    && [...document.querySelectorAll('.ninjaplan-box')].find((b) => b.getBoundingClientRect().bottom > top + 40);
  const was = box && box.getBoundingClientRect().top;
  render();
  const now = box && ninjasPlanBox(box.dataset.key);
  if (now) window.scrollBy({ top: now.getBoundingClientRect().top - Math.max(was, top + 8), behavior: 'instant' });
}

// ── Plan ─────────────────────────────────────────────────────
function ninjasPlanBuildPlan(card) {
  for (const group of ninjasPlanModel.groups) {
    const act = el('section', 'ninjaplan-act' + (NINJAS_PLAN_BREAK_ACTS.includes(group.act) ? ' ninjaplan-act-break' : ''));
    act.appendChild(ninjasPlanBuildActHead(group));
    for (const row of group.all) {
      if (row.media) act.appendChild(el('p', 'ninjaplan-media', row.title));
      else act.appendChild(ninjasPlanBuildBox(row));
    }
    card.appendChild(act);
  }
}

function ninjasPlanBuildActHead(group) {
  const editing = ninjasPlanIsEditing();
  const head = el('div', 'ninjaplan-act-head');
  head.appendChild(el('h3', null, group.label));
  if (editing) {
    const extra = el('button', 'btn-small ninjaplan-extra-btn', 'Tilføj ekstra række');
    extra.type = 'button';
    extra.title = 'Fx Bandintro. Vises også i Mikrofonplan og Cues.';
    extra.addEventListener('click', () => ninjasOpenExtraRowModal(group, null));
    head.appendChild(extra);
  }
  const vagter = ninjasDoc.vagter.filter((v) => v.act === group.act);
  const order = (v) => group.rows.findIndex((r) => r.key === v.fromKey);
  for (const [type, label] of Object.entries(NINJAS_PLAN_VAGTER)) {
    const mine = vagter.filter((v) => v.type === type).sort((a, b) => order(a) - order(b));
    if (!mine.length && !editing) continue;
    const line = el('div', 'ninjaplan-vagt-line');
    line.appendChild(el('span', 'ninjaplan-vagt-label', `${label}:`));
    mine.forEach((vagt, i) => line.appendChild(ninjasPlanBuildVagt(group, vagt, i < mine.length - 1)));
    if (editing) {
      const plus = ninjasAddPlusBtn(`Tilføj ${label.toLowerCase()} i ${group.label}`);
      plus.classList.add('ninjaplan-plus');
      plus.addEventListener('click', () => ninjasPlanOpenVagtModal(group, { type }));
      line.appendChild(plus);
    }
    head.appendChild(line);
  }
  return head;
}

function ninjasPlanBuildVagt(group, vagt, more) {
  const range = ninjasPlanVagtRange(vagt);
  if (!ninjasPlanIsEditing()) {
    const span = el('span', 'ninjaplan-vagt');
    span.appendChild(el('strong', null, vagt.name));
    span.append((range ? ` (${range})` : '') + (more && !ninjasPrinting ? ',' : '')); // in the PDF each has a line
    return span;
  }
  const clash = ninjasPlanVagtClash(vagt);
  const chip = el('button', 'ninjaplan-chip ninjaplan-vagt-chip' + (clash ? ' ninjaplan-chip-warn' : ''));
  chip.type = 'button';
  chip.appendChild(el('strong', null, vagt.name));
  if (range) chip.append(` (${range})`);
  if (clash) chip.appendChild(el('span', 'ninjaplan-vagt-clash', clash));
  chip.title = 'Rediger vagten';
  chip.addEventListener('click', () => ninjasPlanOpenVagtModal(group, vagt));
  return chip;
}

function ninjasPlanVagtClash(vagt) {
  const norm = ninjasNorm(vagt.name);
  const on = ninjasPlanVagtScenes(vagt).filter((r) => r.onStage.has(norm)).map((r) => r.title);
  return on.length ? `Er selv med i ${on.join(', ')}` : '';
}

// ── One scene ────────────────────────────────────────────────
function ninjasPlanNumbers(scene) {
  return new Map(scene.ind.map((item, i) => [item.id, i + 1]));
}

function ninjasPlanBuildBox(row) {
  const editing = ninjasPlanIsEditing();
  const scene = ninjasPlanScene(row.key);
  const box = el('section', 'ninjaplan-box' + (editing ? ' ninjaplan-box-editing' : ''));
  box.dataset.key = row.key;

  const head = el('div', 'ninjaplan-box-head');
  const title = el('h4', row.extra ? 'ninjas-extra-title' : null, editing && row.extra ? null : row.title);
  if (editing && row.extra) {
    const btn = el('button', 'ninjas-extra-btn', row.title);
    btn.type = 'button';
    btn.title = 'Rediger den ekstra række';
    btn.addEventListener('click', () => ninjasOpenExtraRowModal(ninjasPlanModel.scenes.get(row.key).group, row));
    title.appendChild(btn);
  }
  head.appendChild(title);
  // Cue is the Cues sheet's Giver cue: written in either place, shown in both.
  head.append(...ninjasPlanBuildText(row, 'giverCue', 'Cue', 'Hvem giver cue til hvem?'),
    ...ninjasPlanBuildText(row, 'taeppe', 'Tæppe', 'Hvornår åbnes og lukkes tæppet?'));
  box.appendChild(head);
  // The stage shows even with nothing drawn on it, but while reading, two
  // empty lists are left out.
  box.appendChild(ninjasPlanBuildStage(row, scene));
  if (editing || ninjasPlanWithoutUnsent(scene).ind.length || ninjasPlanWithoutUnsent(scene).ud.length) {
    for (const list of Object.keys(NINJAS_PLAN_LISTS)) {
      box.appendChild(editing ? ninjasPlanBuildEditList(row, list, scene) : ninjasPlanBuildReadList(list, scene));
    }
  }
  if (editing) box.appendChild(ninjasPlanBuildPanel(row));
  return box;
}

// While editing, the drawing is the button that opens its editor.
function ninjasPlanBuildStage(row, scene) {
  const svg = ninjasStageSvg(scene.stage, ninjasPlanNumbers(scene));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', scene.stage.length ? `Tegning af scenen til ${row.title}` : 'Tom scene');
  if (!ninjasPlanIsEditing()) {
    const stage = el('div', 'ninjaplan-stage');
    stage.appendChild(svg);
    return stage;
  }
  const draw = el('button', 'ninjaplan-stage ninjaplan-stage-btn');
  draw.type = 'button';
  draw.setAttribute('aria-label', `Rediger tegningen til ${row.title}`);
  draw.append(svg, el('span', 'ninjaplan-stage-hint', scene.stage.length ? 'Rediger tegning' : 'Tegn scenen'));
  draw.addEventListener('click', () => ninjasPlanOpenStage(row));
  return draw;
}

function ninjasPlanBuildText(row, field, label, placeholder) {
  const cellId = `cue|${row.key}|${field}`;
  const value = ninjasGetLocal(cellId);
  if (!ninjasPlanIsEditing()) {
    if (!value) return [];
    const p = el('p', 'ninjaplan-text');
    p.append(el('strong', null, `${label}:`), ` ${value}`);
    return [p];
  }
  const wrap = el('label', 'ninjaplan-text-edit');
  wrap.appendChild(el('span', null, label));
  const ta = el('textarea', 'site-inline-field site-field-labeled ninjas-field ninjas-autogrow');
  ta.rows = 1;
  ta.maxLength = 1000;
  ta.placeholder = placeholder;
  ta.value = value;
  ta.addEventListener('input', () => ninjasAutogrow(ta));
  ta.addEventListener('change', () => ninjasCommitCell(cellId, ta.value, null));
  ninjasWireCommitKeys(ta);
  wrap.appendChild(ta);
  return [wrap];
}

// "2. Taburet (Navn) stilles bagest"
function ninjasPlanBuildReadList(list, scene) {
  const wrap = el('div', `ninjaplan-list ninjaplan-list-${list}`);
  wrap.appendChild(el('h5', null, NINJAS_PLAN_LISTS[list]));
  const rows = scene[list].filter((r) => !ninjasPlanUnsent.has(r.id));
  if (!rows.length) return wrap;
  const ol = el('ol', 'ninjaplan-read');
  for (const item of rows) {
    const li = el('li');
    li.append(item.name);
    if (item.people.length) li.append(item.name ? ' (' : '(', ...ninjasPlanNames(item.people), ')');
    if (item.note) li.append(' ', el('span', 'ninjaplan-note', item.note));
    ol.appendChild(li);
  }
  wrap.appendChild(ol);
  return wrap;
}

function ninjasPlanNames(names) {
  return names.flatMap((name, i) => (i ? [', ', el('strong', null, name)] : [el('strong', null, name)]));
}

// ── Editing a list ───────────────────────────────────────────
function ninjasPlanBuildEditList(row, list, scene) {
  const wrap = el('div', 'ninjaplan-list ninjaplan-list-edit');
  wrap.dataset.list = list;
  wrap.appendChild(el('h5', null, NINJAS_PLAN_LISTS[list]));
  scene[list].forEach((item, i) => wrap.appendChild(ninjasPlanBuildItem(row, list, item, i + 1)));

  // Below the last row: "+", also where a row is dropped to end up last.
  const tail = el('div', 'ninjaplan-list-tail');
  const plus = ninjasAddPlusBtn(`Tilføj til ${NINJAS_PLAN_LISTS[list]}`);
  plus.classList.add('ninjaplan-plus');
  plus.addEventListener('click', () => ninjasPlanAddItem(row.key, list));
  tail.appendChild(plus);
  if (list === 'ud') {
    const copy = el('button', 'btn-small ninjaplan-copy', 'Kopiér fra Rekvisit ind');
    copy.type = 'button';
    copy.addEventListener('click', () => {
      copy.disabled = true;
      ninjasPlanChange(row.key, 'ninjas_plan_copy_list', () => ({}));
    });
    tail.appendChild(copy);
    ninjasPlanShowCopy(copy, scene);
  }
  ninjasPlanWireDrop(tail, row.key, list, null);
  wrap.appendChild(tail);
  return wrap;
}

function ninjasPlanShowCopy(copy, scene) {
  const saved = ninjasPlanWithoutUnsent(scene);
  copy.hidden = !saved.ind.length || saved.ud.length > 0;
}

function ninjasPlanBuildItem(row, list, item, number) {
  const node = el('div', 'ninjaplan-item');
  node.dataset.item = item.id;
  const handle = el('span', 'ninjaplan-handle', '⠿');
  handle.title = 'Træk for at flytte';
  node.append(handle, el('span', 'ninjaplan-number', `${number}.`));

  const field = (key, className, placeholder, maxLength) => {
    const ta = el('textarea', `site-inline-field ninjas-field ninjas-autogrow ${className}`);
    ta.rows = 1;
    ta.maxLength = maxLength;
    ta.placeholder = placeholder;
    ta.setAttribute('aria-label', `${placeholder}, ${NINJAS_PLAN_LISTS[list]} ${number}, ${row.title}`);
    ta.value = item[key];
    ta.addEventListener('input', () => ninjasAutogrow(ta));
    ta.addEventListener('change', () => ninjasPlanSaveItem(row.key, list, item.id, { [key]: ta.value.trim() }));
    return ta;
  };
  const name = field('name', 'ninjaplan-item-name', 'Rekvisit eller opgave', 300);
  if (list === 'ud') {
    // What came in usually goes out again.
    ninjasWireSuggestions(name, () => {
      const scene = ninjasPlanScene(row.key);
      const used = new Set(scene.ud.map((r) => ninjasNorm(r.name)));
      return [...new Set(scene.ind.map((r) => r.name))].filter((n) => n && !used.has(ninjasNorm(n)));
    }, () => ninjasPlanSaveItem(row.key, list, item.id, { name: name.value.trim() }));
  }
  // Enter goes on to the next row, or to a new one after the last.
  name.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    name.blur();
    const rows = ninjasPlanScene(row.key)[list];
    const next = rows[rows.findIndex((r) => r.id === item.id) + 1];
    if (next) ninjasPlanFocusItem(row.key, next.id);
    else if (name.value.trim()) ninjasPlanAddItem(row.key, list);
  });
  const note = field('note', 'ninjaplan-item-note', 'Note', 500);
  ninjasWireCommitKeys(note);

  const people = el('div', 'ninjaplan-people');
  const plus = ninjasAddPlusBtn('Vælg hvem');
  plus.classList.add('ninjaplan-plus', 'ninjaplan-people-plus');
  plus.addEventListener('click', () => siteToggleFieldPopup(plus, () => ninjasPlanOpenPeople(plus, row.key, list, item.id)));
  people.append(el('span', 'ninjaplan-chips'), plus);

  const del = el('button', 'site-icon-btn site-icon-btn-danger ninjaplan-item-delete', '✕');
  del.type = 'button';
  del.title = 'Slet rækken';
  del.setAttribute('aria-label', `Slet række ${number} i ${NINJAS_PLAN_LISTS[list]}`);
  del.addEventListener('click', () => ninjasPlanDeleteItem(row.key, list, ninjasPlanScene(row.key)[list].find((r) => r.id === item.id) || item));

  node.append(name, people, note, del, el('div', 'ninjaplan-clash'));
  ninjasPlanPaintPeople(node, row.key, list, item);

  // Only the handle starts a drag, so text in the fields can be selected.
  const arm = () => { node.draggable = !ninjasPlanUnsent.has(item.id); };
  handle.addEventListener('mousedown', arm);
  handle.addEventListener('touchstart', arm, { passive: true });
  node.addEventListener('dragstart', (e) => {
    ninjasPlanDrag = { rowKey: row.key, list, id: item.id };
    const ghost = ninjasGetDragImageEl();
    ghost.textContent = item.name || 'Række';
    e.dataTransfer.setDragImage(ghost, 12, 16);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', item.name);
    node.classList.add('ninjas-dragging');
  });
  node.addEventListener('dragend', () => {
    node.draggable = false;
    ninjasPlanDrag = null;
    node.classList.remove('ninjas-dragging');
  });
  ninjasPlanWireDrop(node, row.key, list, item.id);
  return node;
}

// The names on a row, red with the reason below when they can't be there.
function ninjasPlanPaintPeople(node, rowKey, list, item) {
  const chips = item.people.map((name) => {
    const clash = ninjasPlanClash(name, rowKey, list);
    const chip = el('span', 'ninjaplan-chip' + (clash ? ' ninjaplan-chip-warn' : ''), name);
    if (clash) chip.title = clash;
    const remove = el('button', 'site-icon-btn site-icon-btn-danger site-icon-btn-sm', '✕');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Fjern ${name}`);
    remove.addEventListener('click', () => ninjasPlanTogglePerson(rowKey, list, item.id, name));
    chip.appendChild(remove);
    return chip;
  });
  node.querySelector('.ninjaplan-chips').replaceChildren(...chips);
  node.querySelector('.ninjaplan-clash').textContent = item.people.map((name) => ninjasPlanClash(name, rowKey, list)).filter(Boolean).join(' ');
}

function ninjasPlanTogglePerson(rowKey, list, id, name) {
  const item = ninjasPlanScene(rowKey)[list].find((r) => r.id === id);
  if (!item) return;
  const norm = ninjasNorm(name);
  const has = item.people.some((p) => ninjasNorm(p) === norm);
  ninjasPlanSaveItem(rowKey, list, id, { people: has ? item.people.filter((p) => ninjasNorm(p) !== norm) : [...item.people, name] });
}

// Updates what depends on a change without rebuilding the fields, so typing
// and an open picker go on undisturbed.
function ninjasPlanRefreshBox(rowKey) {
  const box = ninjasPlanBox(rowKey);
  if (!box) return;
  const scene = ninjasPlanScene(rowKey);
  for (const node of box.querySelectorAll('.ninjaplan-item')) {
    const { list } = node.closest('.ninjaplan-list').dataset;
    const item = scene[list].find((r) => r.id === node.dataset.item);
    if (item) ninjasPlanPaintPeople(node, rowKey, list, item);
  }
  const copy = box.querySelector('.ninjaplan-copy');
  if (copy) ninjasPlanShowCopy(copy, scene);
}

// A row is a drop target that inserts *before* it; beforeId null = the tail.
function ninjasPlanWireDrop(node, rowKey, list, beforeId) {
  let depth = 0;
  const fits = () => ninjasPlanDrag && ninjasPlanDrag.rowKey === rowKey && ninjasPlanDrag.list === list;
  node.addEventListener('dragenter', (e) => {
    if (!fits()) return;
    e.preventDefault();
    depth++;
    node.classList.add('ninjaplan-drop-target');
  });
  node.addEventListener('dragover', (e) => { if (fits()) e.preventDefault(); });
  node.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) node.classList.remove('ninjaplan-drop-target');
  });
  node.addEventListener('drop', (e) => {
    if (!fits()) return;
    e.preventDefault();
    depth = 0;
    node.classList.remove('ninjaplan-drop-target');
    const { id } = ninjasPlanDrag;
    ninjasPlanDrag = null;
    ninjasPlanMoveItem(rowKey, list, id, beforeId);
  });
}

function ninjasPlanMoveItem(rowKey, list, id, beforeId) {
  const rows = ninjasPlanScene(rowKey)[list];
  const moved = rows.find((r) => r.id === id);
  if (!moved || id === beforeId) return;
  const next = rows.filter((r) => r.id !== id);
  const at = beforeId ? next.findIndex((r) => r.id === beforeId) : -1;
  next.splice(at === -1 ? next.length : at, 0, moved);
  if (next.every((r, i) => r.id === rows[i].id)) return;
  ninjasPlanChange(rowKey, 'ninjas_plan_reorder', (scene) => {
    scene[list] = next;
    return { list, order: next.filter((r) => !ninjasPlanUnsent.has(r.id)).map((r) => r.id) };
  });
  ninjasPlanRedrawBox(rowKey);
}

function ninjasPlanOpenStage(row) {
  const scene = ninjasPlanScene(row.key);
  ninjasOpenStageEditor({
    title: row.title,
    objects: scene.stage,
    items: scene.ind.map((item, i) => ({ id: item.id, number: i + 1, name: item.name })).filter((item) => !ninjasPlanUnsent.has(item.id)),
    async onSave(set, remove) {
      const result = await ninjasPlanChange(row.key, 'ninjas_plan_save_stage', () => ({ set, remove }), { quiet: true });
      return result.ok ? null : result.message;
    },
  });
}

// ── Picking names ────────────────────────────────────────────
// Three small marks: the scene before, this one, the one after. Filled = on
// stage, half = on stage but with a video or the like in between, empty = free.
function ninjasPlanMarks(name, rowKey) {
  const status = ninjasPlanStatus(name, rowKey);
  const { prev, next } = ninjasPlanModel.scenes.get(rowKey);
  const marks = el('span', 'ninjaplan-marks');
  const say = (when, state, near) => {
    if (state === 'free') return `${when}: fri`;
    return `${when}: ${near ? `med i ${near.row.title}${near.gap ? ` (${near.gap} imellem)` : ''}` : 'på scenen'}`;
  };
  const text = [say('Før', status.before, prev), say('Nu', status.now, null), say('Efter', status.after, next)];
  for (const state of [status.before, status.now, status.after]) marks.appendChild(el('span', `ninjaplan-mark ninjaplan-mark-${state}`));
  marks.title = text.join('\n');
  marks.setAttribute('role', 'img');
  marks.setAttribute('aria-label', text.join(', '));
  return marks;
}

// A searchable list of names under `anchor`, in groups. sections() gives
// [{title, people: [{name, note?, marks?}]}] and is read again after
// every pick. A name that isn't there can be typed and added.
function ninjasPlanOpenPicker(anchor, { sections, isPicked, onPick, stayOpen, legend }) {
  const pop = el('div', 'site-field-pop ninjaplan-picker');
  const search = el('input', 'ninjaplan-picker-search');
  search.type = 'text';
  search.placeholder = 'Søg eller skriv et navn';
  search.maxLength = 60;
  search.setAttribute('aria-label', 'Søg eller skriv et navn');
  const listEl = el('div', 'ninjaplan-picker-list');
  pop.append(search);
  if (legend) pop.appendChild(ninjasPlanBuildLegend());
  pop.appendChild(listEl);
  let rows = [];
  let active = -1;

  function choose(name) {
    onPick(name);
    if (!stayOpen) { siteCloseFieldPopup(); return; }
    if (search.value) { search.value = ''; active = -1; }
    paint();
  }

  function addRow(name, label, extra) {
    const btn = el('button', 'site-list-row ninjaplan-pick');
    btn.type = 'button';
    btn.tabIndex = -1;
    btn.appendChild(el('span', 'ninjaplan-pick-name', label));
    if (extra.note) btn.appendChild(el('span', 'ninjaplan-pick-note', extra.note));
    if (extra.marks) btn.appendChild(extra.marks);
    const picked = isPicked(name);
    btn.classList.toggle('site-list-selected', picked);
    btn.setAttribute('aria-pressed', picked ? 'true' : 'false');
    btn.addEventListener('mousedown', (e) => e.preventDefault()); // the search field keeps focus
    btn.addEventListener('click', () => choose(name));
    listEl.appendChild(btn);
    rows.push(btn);
  }

  function paint() {
    const typed = ninjasNorm(search.value);
    const scroll = listEl.scrollTop;
    listEl.replaceChildren();
    rows = [];
    let exact = false;
    for (const section of sections()) {
      const people = section.people.filter((p) => !typed || ninjasNorm(p.name).includes(typed));
      if (!people.length) continue;
      listEl.appendChild(el('div', 'ninjaplan-picker-title', section.title));
      for (const person of people) {
        if (ninjasNorm(person.name) === typed) exact = true;
        addRow(person.name, person.name, person);
      }
    }
    if (typed && !exact) addRow(search.value.trim(), `Tilføj "${search.value.trim()}"`, {});
    if (!rows.length) listEl.appendChild(el('p', 'site-hint', 'Ingen navne endnu. Skriv et for at tilføje det.'));
    listEl.scrollTop = scroll;
    if (active >= rows.length) active = rows.length - 1;
    paintActive();
  }

  function paintActive() {
    rows.forEach((r, i) => r.classList.toggle('ninjaplan-pick-active', i === active));
    if (rows[active]) rows[active].scrollIntoView({ block: 'nearest' });
  }

  search.addEventListener('input', () => { active = search.value.trim() ? 0 : -1; paint(); });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!rows.length) return;
      active = e.key === 'ArrowDown' ? (active + 1) % rows.length : (active - 1 + rows.length) % rows.length;
      paintActive();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (rows[active]) rows[active].click();
    }
  });
  paint();
  siteOpenFieldPopup(anchor, pop);
  // On a phone the keyboard would cover the list, so there you tap to search.
  if (window.matchMedia('(hover: hover)').matches) search.focus();
}

function ninjasPlanBuildLegend() {
  const legend = el('p', 'ninjaplan-legend');
  for (const [state, text] of [['on', 'på scenen'], ['gap', 'på scenen, men pause imellem'], ['free', 'fri']]) {
    const part = el('span');
    part.append(el('span', `ninjaplan-mark ninjaplan-mark-${state}`), ` ${text}`);
    legend.appendChild(part);
  }
  legend.appendChild(el('span', null, 'Rækkefølge: før, nu, efter'));
  return legend;
}

// Who can carry this row in or out, best choices first.
function ninjasPlanOpenPeople(anchor, rowKey, list, id) {
  const current = () => ninjasPlanScene(rowKey)[list].find((r) => r.id === id) || { people: [] };
  const near = list === 'ind' ? 'before' : 'after';
  const sections = () => {
    const stage = [];
    const free = [];
    const next = [];
    const vagt = [];
    const other = [];
    for (const { name, kind } of ninjasPlanModel.people.values()) {
      const status = ninjasPlanStatus(name, rowKey);
      const person = { name, marks: ninjasPlanMarks(name, rowKey) };
      if (status.vagt) vagt.push({ ...person, note: NINJAS_PLAN_VAGTER[status.vagt] });
      else if (kind !== 'cast') other.push({ ...person, marks: null });
      // In the scene, unless they can't make it to this row from the one
      // before (or after). Everyone else is free only when both sides are;
      // the marks tell which side it is.
      else if (status.now === 'on' && status[near] !== 'on') stage.push(person);
      else if (status.before === 'on' || status.after === 'on') next.push(person);
      else free.push(person);
    }
    for (const people of [stage, free, next, vagt, other]) people.sort((a, b) => ninjasPlanByName(a.name, b.name));
    // A new name someone just added is in the plan, but not in the model yet.
    const known = new Set([...ninjasPlanModel.people.keys(), ...NINJAS_PLAN_CROWDS.map(ninjasNorm)]);
    const added = current().people.filter((p) => !known.has(ninjasNorm(p))).map((name) => ({ name }));
    return [
      { title: 'Med i scenen', people: stage },
      { title: 'Fri', people: free },
      { title: 'På scenen lige før/efter', people: next },
      { title: 'På vagt', people: vagt },
      { title: 'Andre', people: [...NINJAS_PLAN_CROWDS.map((name) => ({ name })), ...added, ...other] },
    ];
  };
  ninjasPlanOpenPicker(anchor, {
    sections,
    legend: true,
    stayOpen: true,
    isPicked: (name) => current().people.some((p) => ninjasNorm(p) === ninjasNorm(name)),
    onPick: (name) => ninjasPlanTogglePerson(rowKey, list, id, name),
  });
}

// ── "Hvem er fri?" under a scene ─────────────────────────────
function ninjasPlanBuildPanel(row) {
  const wrap = el('div', 'ninjaplan-panel');
  const body = el('div', 'ninjaplan-panel-body');
  const fill = () => { if (!body.childElementCount) ninjasPlanFillPanel(body, row); };
  const open = ninjasPlanOpenPanels.has(row.key);
  const { heading } = siteCollapseHeading('h5', 'Hvem er fri?', {
    open,
    body,
    onToggle(isOpen) {
      if (isOpen) { ninjasPlanOpenPanels.add(row.key); fill(); } else ninjasPlanOpenPanels.delete(row.key);
    },
  });
  if (open) fill();
  wrap.append(heading, body);
  return wrap;
}

function ninjasPlanFillPanel(body, row) {
  const groups = [
    { title: 'Fri hele vejen', people: [] },
    { title: 'Fri før og nu', people: [] },
    { title: 'Fri nu og efter', people: [] },
    { title: 'Kun fri nu', people: [] },
    { title: 'På scenen', people: [] },
    { title: 'På vagt', people: [] },
  ];
  const [all, before, after, only, stage, vagt] = groups;
  for (const { name, kind } of ninjasPlanModel.people.values()) {
    if (kind !== 'cast') continue;
    const status = ninjasPlanStatus(name, row.key);
    const canIn = status.before !== 'on';
    const canOut = status.after !== 'on';
    const group = status.vagt ? vagt : status.now === 'on' ? stage : canIn && canOut ? all : canIn ? before : canOut ? after : only;
    group.people.push(name);
  }
  for (const group of groups) {
    if (!group.people.length) continue;
    const line = el('div', 'ninjaplan-free-group');
    line.appendChild(el('span', 'ninjaplan-free-title', group.title));
    const names = el('div', 'ninjaplan-free-names');
    for (const name of group.people.sort(ninjasPlanByName)) {
      const btn = el('button', 'ninjaplan-chip ninjaplan-free-btn', name);
      btn.type = 'button';
      btn.appendChild(ninjasPlanMarks(name, row.key));
      btn.addEventListener('click', () => siteToggleFieldPopup(btn, () => ninjasPlanOpenPutOn(btn, row, name)));
      names.appendChild(btn);
    }
    line.appendChild(names);
    body.appendChild(line);
  }
  body.appendChild(ninjasPlanBuildLegend());
  body.lastChild.prepend(el('span', null, 'Klik på et navn for at sætte det på en rekvisit.'));
}

// The scene's rows, to put one person on (or take them off again).
function ninjasPlanOpenPutOn(anchor, row, name) {
  const pop = el('div', 'site-field-pop site-dd-pop ninjaplan-put-on');
  const paint = () => {
    pop.replaceChildren(el('div', 'ninjaplan-picker-title', name));
    let any = false;
    for (const { list, item, number } of ninjasPlanItems([row.key])) {
      if (ninjasPlanUnsent.has(item.id)) continue;
      any = true;
      const picked = item.people.some((p) => ninjasNorm(p) === ninjasNorm(name));
      const btn = el('button', 'site-list-row' + (picked ? ' site-list-selected' : ''),
        `${list === 'ind' ? 'Ind' : 'Ud'} ${number}. ${item.name || 'Uden navn'}`);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', picked ? 'true' : 'false');
      btn.addEventListener('click', () => { ninjasPlanTogglePerson(row.key, list, item.id, name); paint(); });
      pop.appendChild(btn);
    }
    if (!any) pop.appendChild(el('p', 'site-hint', 'Tilføj en rekvisit først.'));
  };
  paint();
  siteOpenFieldPopup(anchor, pop);
}

// ── Tæppevagt and brandvagt ──────────────────────────────────
// vagt: a saved one, or {type} for a new one.
function ninjasPlanOpenVagtModal(group, vagt) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose(
    vagt.id ? 'Rediger vagt' : `Ny vagt i ${group.label}`);
  modal.classList.add('site-modal-sm');
  const type = siteCreateDropdownField(Object.entries(NINJAS_PLAN_VAGTER).map(([value, label]) => ({ value, label })), vagt.type);
  const scenes = group.rows.map((r) => ({ value: r.key, label: r.title }));
  const known = (key) => (group.rows.some((r) => r.key === key) ? key : '');
  const from = siteCreateDropdownField([{ value: '', label: 'Aktens start' }, ...scenes], known(vagt.fromKey));
  const to = siteCreateDropdownField([{ value: '', label: 'Aktens slut' }, ...scenes], known(vagt.toKey));

  let name = vagt.name || '';
  const who = el('button', 'site-field-btn');
  who.type = 'button';
  const warning = el('p', 'ninjas-error');
  const draft = () => ({ id: vagt.id, act: group.act, type: type.value, name, fromKey: from.value || null, toKey: to.value || null });
  const paint = () => {
    who.textContent = name || 'Vælg';
    const clash = name ? ninjasPlanVagtClash(draft()) : '';
    warning.textContent = clash ? `${clash}.` : '';
  };
  who.addEventListener('click', () => siteToggleFieldPopup(who, () => ninjasPlanOpenPicker(who, {
    sections() {
      const covered = ninjasPlanVagtScenes(draft());
      const free = [];
      const busy = [];
      const other = [];
      for (const { name: person, kind } of ninjasPlanModel.people.values()) {
        const on = covered.filter((r) => {
          const status = ninjasPlanStatus(person, r.key, vagt.id);
          return status.now === 'on' || status.vagt;
        });
        const note = on.slice(0, 2).map((r) => r.title).join(', ') + (on.length > 2 ? ` og ${on.length - 2} til` : '');
        const entry = { name: person, note, busy: on.length };
        (on.length ? busy : kind === 'cast' ? free : other).push(entry);
      }
      const byName = (a, b) => ninjasPlanByName(a.name, b.name);
      free.sort(byName);
      busy.sort((a, b) => a.busy - b.busy || byName(a, b));
      other.sort(byName);
      return [
        { title: 'Fri i hele vagten', people: free },
        { title: 'Optaget undervejs', people: busy },
        { title: 'Andre', people: other },
      ];
    },
    isPicked: (person) => ninjasNorm(person) === ninjasNorm(name),
    onPick(person) { name = person; error.textContent = ''; paint(); },
  })));
  for (const field of [from, to]) field.addEventListener('change', paint);
  form.append(siteEditField('Vagt', type), siteEditField('Fra', from), siteEditField('Til og med', to), siteEditField('Navn', who), warning);
  paint();

  actions.classList.add('ninjas-modal-actions');
  const run = async (action, body) => {
    error.textContent = '';
    const result = await ninjasApi(action, body);
    if (!result.ok) { error.textContent = result.message || 'Kunne ikke gemme.'; return false; }
    ninjasDoc.vagter = result.data.vagter;
    close();
    ninjasPlanKeepPlace(ninjasRender);
    return true;
  };
  if (vagt.id) {
    const del = ninjasPillBtn('Slet', 'site-btn-danger');
    del.addEventListener('click', async () => {
      del.disabled = true;
      if (!await run('ninjas_plan_delete_vagt', { id: vagt.id })) del.disabled = false;
    });
    actions.appendChild(del);
  }
  const save = ninjasPillBtn('Gem', 'site-btn-success');
  save.addEventListener('click', async () => {
    if (!name) { error.textContent = 'Vælg, hvem der har vagten.'; return; }
    const at = (key, none) => (key ? group.rows.findIndex((r) => r.key === key) : none);
    if (at(from.value, 0) > at(to.value, group.rows.length)) { error.textContent = 'Vagten slutter, før den starter.'; return; }
    save.disabled = true;
    if (!await run('ninjas_plan_save_vagt', { vagt: draft() })) save.disabled = false;
  });
  actions.appendChild(save);
}

// ── Overblik ─────────────────────────────────────────────────
// The names of everyone with something to do in the show.
function ninjasPlanBusyNames() {
  return [...ninjasPlanModel.people.values()]
    .filter((p) => p.kind === 'cast' || ninjasPlanHasJob(p.name))
    .map((p) => p.name).sort(ninjasPlanByName);
}

// People down, scenes across. I/U = carries in/out, T/B = on vagt.
function ninjasPlanBuildOverview(card) {
  const model = ninjasPlanModel;
  const people = ninjasPlanBusyNames();
  if (!people.length) {
    card.appendChild(el('p', 'site-empty', 'Der er ingen navne i Manus endnu.'));
    return;
  }

  const legend = el('p', 'ninjaplan-legend ninjaplan-ov-legend');
  for (const [className, letter, text] of [['on', '', 'På scenen'], ['task', 'I', 'Bærer ind'], ['task', 'U', 'Bærer ud'],
    ['vagt', 'T', 'Tæppevagt'], ['vagt', 'B', 'Brandvagt'], ['clash', '', 'Kritisk skift'], ['pause', '', 'Video eller band imellem']]) {
    const part = el('span');
    part.append(el('span', `ninjaplan-ov-key ninjaplan-ov-${className}`, letter), ` ${text}`);
    legend.appendChild(part);
  }

  const wrap = el('div', 'ninjas-table-wrap ninjaplan-ov-wrap');
  const table = el('table', 'ninjas-table ninjaplan-ov site-sheet site-sheet-lines');
  const thead = el('thead');
  const actRow = el('tr', 'ninjas-head-row');
  const sceneRow = el('tr', 'ninjas-head-row');
  const corner = el('th', 'ninjas-col-title');
  corner.rowSpan = 2;
  actRow.appendChild(corner);
  const columns = [];
  for (const group of model.groups) {
    if (!group.rows.length) continue;
    const th = el('th', 'ninjaplan-ov-act');
    th.appendChild(el('span', null, group.label)); // stays in view while its act does
    th.colSpan = group.rows.length;
    actRow.appendChild(th);
    group.rows.forEach((row, i) => {
      // A thicker line where there is a break since the scene before.
      const at = group.all.indexOf(row);
      const line = i === 0 ? ' ninjaplan-ov-act' : group.all[at - 1].media || group.all[at - 1].extra || row.extra ? ' ninjaplan-ov-pause' : '';
      columns.push({ row, line });
      const title = el('th', `ninjaplan-ov-scene${line}`);
      title.title = row.title;
      title.appendChild(el('span', null, row.title));
      sceneRow.appendChild(title);
    });
  }
  thead.append(actRow, sceneRow);

  const tbody = el('tbody');
  for (const name of people) {
    const tr = el('tr', 'ninjas-row');
    const nameCell = el('td', 'ninjas-col-title');
    const btn = el('button', 'ninjaplan-ov-name', name);
    btn.type = 'button';
    btn.title = `Vis ${name}s vej gennem revyen`;
    btn.addEventListener('click', () => ninjasPlanShowPerson(name));
    nameCell.appendChild(btn);
    tr.appendChild(nameCell);
    for (const { row, line } of columns) tr.appendChild(ninjasPlanOverviewCell(name, row, line));
    tbody.appendChild(tr);
  }
  table.style.setProperty('--ov-cols', columns.length); // centres the scenes, see the CSS
  table.append(thead, tbody);
  wrap.appendChild(table);
  card.append(legend, wrap);
  if (!ninjasPrinting) siteStickyHead(thead);
}

function ninjasPlanOverviewCell(name, row, line) {
  const status = ninjasPlanStatus(name, row.key);
  const scene = ninjasPlanScene(row.key);
  const lists = Object.keys(NINJAS_PLAN_LISTS).filter((list) => scene[list].some((item) => ninjasPlanIsOn(item, name, row.key)));
  const clash = lists.map((list) => ninjasPlanClash(name, row.key, list)).find(Boolean)
    || (status.vagt && status.now === 'on' ? `${name} er både på scenen og på ${NINJAS_PLAN_VAGTER[status.vagt].toLowerCase()}.` : '');
  const letters = lists.map((list) => (list === 'ind' ? 'I' : 'U')).join('') + (status.vagt ? (status.vagt === 'brand' ? 'B' : 'T') : '');
  const td = el('td', 'ninjaplan-ov-cell' + line, letters);
  if (status.now === 'on') td.classList.add('ninjaplan-ov-on');
  else if (lists.length) td.classList.add('ninjaplan-ov-task');
  else if (status.vagt) td.classList.add('ninjaplan-ov-vagt');
  if (clash) td.classList.add('ninjaplan-ov-clash');
  const what = [
    status.now === 'on' ? `På scenen (${status.roles.join(', ')})` : '',
    ...lists.map((list) => (list === 'ind' ? 'Bærer ind' : 'Bærer ud')),
    status.vagt ? NINJAS_PLAN_VAGTER[status.vagt] : '',
  ].filter(Boolean);
  td.title = `${name}, ${row.title}: ${what.join(', ') || 'fri'}${clash ? `\n${clash}` : ''}`;
  return td;
}

// ── Person ───────────────────────────────────────────────────
// The chosen person as this revy spells the name, or '' if they aren't in it.
function ninjasPlanPersonName() {
  const person = ninjasPlanModel.people.get(ninjasNorm(ninjasPlanPerson));
  return person ? person.name : '';
}

// The "Person" button is a menu of names, like "Manus" on the Manus page:
// the view only opens once a name is clicked. First in it is the PDF with
// everybody's sheet, except those who have nothing to do.
function ninjasPlanOpenPersonMenu(btn) {
  if (!ninjasPlanModel.people.size) { siteShowToast('Der er ingen navne i Manus endnu.'); return; }
  siteToggleFieldPopup(btn, () => {
    const names = [...ninjasPlanModel.people.values()].map((p) => p.name).sort(ninjasPlanByName);
    const current = ninjasPlanView === 'person' ? ninjasPlanPersonName() : null;
    const pop = el('div', 'site-field-pop site-dd-pop');
    const addRow = (label, onClick) => {
      const row = el('button', 'site-list-row' + (label === current ? ' site-list-selected' : ''), label);
      row.type = 'button';
      row.addEventListener('click', () => { siteCloseFieldPopup(); onClick(); });
      pop.appendChild(row);
      return row;
    };
    const busy = ninjasPlanBusyNames();
    if (busy.length) {
      const all = addRow('Download alle', () => ninjasPdfDownload(btn, 'person', 'Ninja_individual', busy));
      all.classList.add('ninjaplan-download-all');
      all.title = 'Én PDF med alles ark';
      all.prepend(ninjasPlanDownloadIcon());
    }
    for (const name of names) addRow(name, () => ninjasPlanShowPerson(name));
    siteOpenFieldPopup(btn, pop);
  });
}

function ninjasPlanShowPerson(name) {
  ninjasPlanPerson = name;
  ninjasPlanStore(NINJAS_PLAN_PERSON_KEY, name);
  ninjasPlanShow('person');
  window.scrollTo(0, 0);
}

function ninjasPlanBuildPerson(card, name) {
  card.appendChild(el('p', 'ninjaplan-person-name', name));
  const onStage = [...ninjasPlanModel.scenes.values()].some(({ row }) => row.onStage.has(ninjasNorm(name)));
  if (!onStage && !ninjasPlanHasJob(name)) {
    card.appendChild(el('p', 'site-empty', `${name} har ingen scener, rekvisitter eller vagter.`));
    return;
  }
  for (const group of ninjasPlanModel.groups) {
    if (!group.all.length) continue;
    const act = el('section', 'ninjaplan-person-act');
    act.appendChild(el('h3', null, group.label));
    act.append(...group.all.map((row) => ninjasPlanPersonRow(name, row)));
    card.appendChild(act);
  }
}

// One scene, video or band song for one person: only a title when they have
// nothing to do in it, so the breaks between their scenes can be seen.
function ninjasPlanPersonRow(name, row) {
  const node = el('div', 'ninjaplan-person-scene ninjaplan-person-idle');
  node.appendChild(el('h4', null, row.title));
  const onStage = row.media ? null : row.onStage.get(ninjasNorm(name));
  const vagt = ninjasDoc.vagter.find((v) => ninjasNorm(v.name) === ninjasNorm(name) && ninjasPlanVagtRows(v).includes(row));
  const lines = [];
  for (const { list, item, number } of row.media ? [] : ninjasPlanItems([row.key])) {
    if (!ninjasPlanIsOn(item, name, row.key)) continue;
    const line = el('li');
    line.append(el('strong', null, list === 'ind' ? 'Ind:' : 'Ud:'), ` ${number}. ${item.name}`);
    const others = item.people.filter((p) => ninjasNorm(p) !== ninjasNorm(name));
    if (others.length) line.append(` (med ${others.join(', ')})`);
    if (item.note) line.append(' ', el('span', 'ninjaplan-note', item.note));
    lines.push(line);
  }
  if (vagt) lines.push(el('li', 'ninjaplan-person-stage', NINJAS_PLAN_VAGTER[vagt.type]));
  if (!onStage && !lines.length) return node;
  node.classList.remove('ninjaplan-person-idle');
  const ul = el('ul');
  const firstOut = lines.findIndex((line) => line.firstChild.textContent === 'Ud:');
  if (onStage) {
    const stage = el('li', 'ninjaplan-person-stage', `På scenen (${onStage.roles.join(', ')})`);
    lines.splice(firstOut === -1 ? lines.length : firstOut, 0, stage); // in the order it happens
  }
  ul.append(...lines);
  node.appendChild(ul);
  return node;
}
