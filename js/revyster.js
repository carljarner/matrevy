/* =========================================================
   Matematikrevyen – Koordinator's "Revyster" tab (koordinator.html)

   Who is in the revy, and in which areas: one box per area (the same ones
   as in the Program), and under them a list of everybody.

   Hardly any names are typed in here. The sign-up form connected by hand
   gives everybody's names and nothing else about them (phone numbers, food
   and so on are only in Formularer), and each area's names come from the
   page that already keeps them (Bandet, Rekvisitten, Manus, Forsidens
   Bosser), from what people ticked in the form, or, for the few areas
   nobody else keeps, from here. All of it is read fresh every time the tab
   is opened. What is saved is only what belongs to the tab: the areas, the
   connection, names typed in by hand, and notes, hidden marks and hand-made
   links on names from elsewhere.

   The other lists say "Anna", "Anna T." or "Anna**" where the form says
   the full name, so most of this file is about finding out who is who
   (koordRevBuildModel).

   Loaded before koordinator.js, whose helpers it uses, so nothing here may
   run anything from there while loading. createElement/textContent only,
   never innerHTML.
   ========================================================= */

'use strict';

// ── The areas ────────────────────────────────────────────────

// Where an area's names can come from (↔ koord_revyster_sources() on the
// server). `page` is the page they are kept on (SITE_PAGES' href).
const KOORD_REV_SOURCES = [
  { value: 'manuel', label: 'Skrives ind her' },
  { value: 'form', label: 'Tilmeldingen: dem, der har meldt sig', place: 'Tilmeldingen', page: 'forms' },
  { value: 'forside', label: 'Forsiden: Bosser', place: 'Forsiden', page: 'index' },
  { value: 'cast', label: 'Manus: alle på scenen', place: 'Manus', page: 'manus' },
  { value: 'instruktoer', label: 'Manus: instruktører', place: 'Manus', page: 'manus' },
  { value: 'koreograf', label: 'Manus: koreografer', place: 'Manus', page: 'manus' },
  { value: 'sangboss', label: 'Manus: sangboss', place: 'Manus', page: 'manus' },
  { value: 'forfattere', label: 'Manus: forfattere', place: 'Manus', page: 'manus' },
  { value: 'band', label: 'Bandet: Bandmedlemmer', place: 'Bandet', page: 'band' },
  { value: 'rekvisit', label: 'Rekvisitten: Hvem, hvornår?', place: 'Rekvisitten', page: 'rekvisitten' },
];

// The Program's headings, for the first revy to use the tab. Every later one
// starts with the areas of the one before (the server's
// koord_revyster_inherited_sections). `options` are answers in the sign-up
// form and `boss` a line in Forsidens Bosser, both as they were in 2026.
const KOORD_REV_DEFAULT_SECTIONS = [
  { id: 'koordinatorer', title: 'Koordinatorer', source: 'forside', options: ['Koordinator'], boss: 'Koordinatorer' },
  { id: 'instruktoerer', title: 'Instruktører', source: 'forside', options: ['Instruktør'], boss: 'Instruktører' },
  { id: 'sanginstruktoer', title: 'Sanginstruktør', source: 'sangboss', options: [], boss: '' },
  { id: 'koreografer', title: 'Koreografer', source: 'koreograf', options: ['Koreograf'], boss: 'Koreografbosser' },
  { id: 'scene', title: 'Skuespil, Sang og Dans', source: 'cast', options: ['Sceneperson', 'Ninja (men ikke andre sceneroller)'], boss: '' },
  { id: 'band', title: 'Band', source: 'band', options: ['Band'], boss: 'Bandboss' },
  { id: 'texnik', title: 'TeXnik', source: 'form', options: ['Texnik'], boss: '' },
  { id: 'hjemmeside', title: 'Hjemmesideansvarlig', source: 'manuel', options: [], boss: '' },
  { id: 'rekvisitter', title: 'Rekvisitter og Kostumer', source: 'rekvisit', options: ['Rekvisit'], boss: 'Rekvisitbosser' },
  { id: 'scenemestre', title: 'Scenemestre', source: 'forside', options: [], boss: 'Scenemestre' },
  { id: 'sammenholdet', title: 'Sammenholdet', source: 'form', options: ['Sammenholdet'], boss: 'Sammenholdsboss' },
  { id: 'tshirt', title: 'T-shirt-ansvarlig', source: 'manuel', options: [], boss: '' },
  { id: 'manuskript', title: 'Manuskript', source: 'forfattere', options: [], boss: 'Manusbosser' },
  { id: 'makeup', title: 'Makeup', source: 'form', options: ['Makeup'], boss: 'Makeupboss' },
  { id: 'oekonomi', title: 'Økonomi', source: 'forside', options: [], boss: 'Økonomiboss' },
  { id: 'kamera', title: 'Kameracrew', source: 'manuel', options: [], boss: '' },
];

function koordRevSource(value) {
  return KOORD_REV_SOURCES.find((s) => s.value === value) || KOORD_REV_SOURCES[0];
}

// ── State ────────────────────────────────────────────────────
const KOORD_REV_REVY_KEY = 'matrevy-koord-rev-revy';
const KOORD_REV_LIST_COLLAPSED_KEY = 'matrevy-koord-rev-list-collapsed';

let koordRevFolder = null;    // the picked revy; null until the tab is first shown
let koordRevLive = null;      // {form, bosser, band, rekvisit, scenes, cast}: what the names are read from
let koordRevDraft = null;     // {sections, connection}; null = not read yet
let koordRevBase = null;      // the same as this tab last knew it on the server
let koordRevRev = 0;          // and the server's save counter for it
let koordRevSeen = '';        // the last read, to skip a redraw when nothing is new
let koordRevLoadError = null;
let koordRevSaveError = null;
let koordRevEditing = false;
let koordRevQuery = '';
let koordRevFilter = 'alle';  // 'alle' | 'mangler' | 'uden'
let koordRevDragSection = null;

// ── The saved document ───────────────────────────────────────

// Save shape, keys in a fixed order (the dirty check compares serialized
// documents). A name typed in by hand needs a name; one from elsewhere is
// only worth saving with something on it.
function koordRevShape(doc) {
  return {
    sections: doc.sections.map((s) => ({
      id: s.id,
      title: s.title,
      source: s.source,
      options: s.options.slice(),
      boss: s.boss,
      people: (s.people || []).map((p) => {
        const note = (p.note || '').trim();
        return {
          id: p.id,
          name: (p.name || '').trim().slice(0, 200), // the server's limit
          ...(note ? { note } : {}),
          ...(p.hidden ? { hidden: true } : {}),
          ...(p.manual ? { manual: true } : {}),
          ...(typeof p.link === 'string' ? { link: p.link } : {}),
        };
      }).filter((p) => p.name && (p.manual || p.note || p.hidden || 'link' in p)),
    })),
    connection: doc.connection ? {
      formId: doc.connection.formId,
      formTitle: doc.connection.formTitle,
      nameField: doc.connection.nameField,
      areaField: doc.connection.areaField,
    } : null,
  };
}

function koordRevIsDirty() {
  return Boolean(koordRevDraft) && !koordSame(koordRevShape(koordRevDraft), koordRevBase);
}

// Same merge as Masterplan and Lokalebooking (koordMergeList), with an
// area's people merged one by one.
function koordRevMergeDoc(base, mine, theirs, ctx) {
  const mergeSection = (b, m, t, c) => {
    const { people: bPeople, ...bRest } = b || {};
    const { people: mPeople, ...mRest } = m;
    const { people: tPeople, ...tRest } = t;
    return { ...koordMergeFields(bRest, mRest, tRest, c), people: koordMergeList(bPeople, mPeople, tPeople, c) };
  };
  return koordRevShape({
    sections: koordMergeList(base.sections, mine.sections, theirs.sections, ctx, mergeSection),
    connection: koordMergeValue(base.connection, mine.connection, theirs.connection, ctx),
  });
}

async function koordRevSaveNow() {
  if (!koordRevDraft) return { ok: true, message: '' };
  const folder = koordRevFolder;
  const sent = koordRevShape(koordRevDraft);
  const ctx = { tookTheirs: false, conflicts: 0 };
  let mine = sent;
  let base = koordRevBase;
  let rev = koordRevRev;
  let result;
  for (let attempt = 1; ; attempt++) {
    result = await koordBudgetApi('koord_revyster_save', { folder, rev, ...mine });
    if (result.ok) break;
    if (result.error !== 'stale' || attempt >= KOORD_MERGE_ATTEMPTS) return result;
    const read = await koordBudgetApi('koord_revyster_read', { folder });
    if (!read.ok) return read;
    const theirs = koordRevDocFrom(read.data);
    mine = koordRevMergeDoc(base, mine, theirs, ctx);
    base = theirs;
    rev = read.data.rev;
  }
  koordRevRev = result.data.rev;
  koordRevBase = mine;
  if (ctx.tookTheirs) {
    // Edits made while the save was out stay on top.
    koordRevDraft = koordRevMergeDoc(sent, koordRevShape(koordRevDraft), mine, { tookTheirs: false, conflicts: 0 });
    koordRevRender();
  }
  koordMergeToast('Revysterne er', ctx);
  return result;
}

const koordRevAutosave = siteCreateAutosave({
  save: koordRevSaveNow,
  onStatus(state, message) {
    if (state === 'saved') koordRevSaveError = null;
    else if (state === 'error') koordRevSaveError = message;
    koordRevPaintSaveStatus();
  },
});

function koordRevPaintSaveStatus() {
  koordPaintAutosaveStatus(document.getElementById('koord-rev-save-status'),
    koordRevAutosave.isBusy(), koordRevSaveError, koordRevIsDirty());
}

// After every edit. A draft that was never edited isn't saved, so just
// looking at a revy doesn't create a document for it.
function koordRevChanged() {
  if (koordRevIsDirty()) koordRevAutosave.schedule();
  koordRevPaintSaveStatus();
}

// ── Reading ──────────────────────────────────────────────────

function koordRevDocFrom(data) {
  return koordRevShape({
    sections: (data.sections || KOORD_REV_DEFAULT_SECTIONS).map((s) => ({ ...s, people: s.people || [] })),
    connection: data.connection || null,
  });
}

// A closed revy's scenes and cast, as Afslut revyen saved them in the
// archive. Flattened like embed-scenes.js does; empty when there are none.
async function koordRevReadSnapshot(folder) {
  const read = async (name) => {
    try {
      const res = await fetch(`archive/${encodeURIComponent(folder)}/snapshot/${name}.json`);
      return res.ok ? await res.json() : null;
    } catch (e) {
      return null;
    }
  };
  const [scenes, cast] = await Promise.all([read('scenes'), read('cast')]);
  return {
    scenes: ((scenes && scenes.acts) || []).flatMap((act) => act.scenes || []),
    cast: (cast && cast.cast) || [],
  };
}

// The running revy's, with a save made in this browser first (like Fravær).
function koordRevCurrentManus() {
  const override = siteLoadOverride('manus') || {};
  return {
    scenes: override.scenes || (typeof SCENES_DATA !== 'undefined' ? SCENES_DATA : []),
    cast: override.cast || (typeof CAST_DATA !== 'undefined' ? CAST_DATA : []),
  };
}

// Reads the picked revy, also when it's already on the page: somebody may
// have signed up or been added to Bandet since. Left alone while it's being
// edited or saved.
async function koordRevLoad() {
  const folder = koordRevFolder;
  const occupied = () => folder !== koordRevFolder
    || (koordRevDraft && (koordRevEditing || koordRevAutosave.hasUnsaved()));
  if (occupied()) return;
  const [read, manus] = await Promise.all([
    siteIsFileProtocol()
      ? { ok: false, message: 'Kan kun hentes på matematikrevy.dk.' }
      : koordBudgetApi('koord_revyster_read', { folder }),
    folder === koordCurrentFolder() ? koordRevCurrentManus() : koordRevReadSnapshot(folder),
  ]);
  if (occupied()) return;
  if (!read.ok) {
    if (!koordRevDraft) {
      koordRevLoadError = read.message || 'Kunne ikke hentes.';
      koordRevRender();
    }
    return;
  }
  koordRevLoadError = null;
  const seen = JSON.stringify([read.data, manus]);
  if (koordRevDraft && seen === koordRevSeen) return;
  koordRevSeen = seen;
  const { form, bosser, band, rekvisit } = read.data;
  koordRevLive = { form, bosser, band, rekvisit, ...manus };
  koordRevBase = koordRevDocFrom(read.data);
  koordRevDraft = structuredClone(koordRevBase);
  koordRevRev = read.data.rev;
  koordRevRender();
}

// Saves what's pending first, so a switch never drops an edit.
async function koordRevSwitchRevy(folder) {
  if (folder === koordRevFolder) return;
  await koordRevAutosave.flush();
  if (koordRevAutosave.hasUnsaved()) {
    siteShowToast('Ændringerne kunne ikke gemmes, så der er ikke skiftet revy. Prøv igen.');
    koordRevRender();
    return;
  }
  koordRevPickFolder(folder);
  koordRevRender();
  koordRevLoad();
}

// Also run by Start ny revy, so the tab opens on the new one.
function koordRevPickFolder(folder) {
  koordRevFolder = folder;
  koordRevDraft = null;
  koordRevLoadError = null;
  koordRevEditing = false;
  koordRevQuery = '';
  koordRevFilter = 'alle';
  try { localStorage.setItem(KOORD_REV_REVY_KEY, folder); } catch (e) { /* ignore */ }
}

// ── Who is who ───────────────────────────────────────────────

// Rekvisitten marks some names with asterisks.
function koordRevCleanName(name) {
  return String(name || '').replace(/\*/g, ' ').replace(/\s+/g, ' ').trim();
}

// Fravær's name parts, with hyphens as spaces and æ/ø/å as plain letters,
// since the lists have names written both ways.
function koordRevTokens(name) {
  return koordFraNameTokens(koordRevCleanName(name).replace(/-/g, ' '))
    .map((part) => part.replace(/æ/g, 'ae').replace(/ø/g, 'o').replace(/å/g, 'a'));
}

function koordRevNameKey(name) {
  return koordRevTokens(name).join(' ');
}

// Whether two names can be the same person's: the same first name, and every
// other part of the shorter one is in the longer one, in full or as an initial.
function koordRevNamesFit(a, b) {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (!short.length || short[0] !== long[0]) return false;
  const rest = long.slice(1);
  return short.slice(1).every((part) => rest.some((word) =>
    (part.length === 1 || word.length === 1 ? word[0] === part[0] : word === part)));
}

// The one person in `pool` the name must be, or null when nobody or more
// than one fits. The full name settles it.
function koordRevFindPerson(name, pool) {
  const tokens = koordRevTokens(name);
  const key = tokens.join(' ');
  const exact = tokens.length > 1 && pool.find((p) => p.key === key);
  if (exact) return exact;
  const fits = pool.filter((p) => koordRevNamesFit(tokens, koordRevTokens(p.name)));
  return fits.length === 1 ? fits[0] : null;
}

// Everybody who has answered the sign-up form, one per name. Who answered
// twice counts once, with the newest answer (they come in the order they were sent).
function koordRevSignedUp() {
  const { connection } = koordRevDraft;
  const { form } = koordRevLive;
  if (!connection || !form) return [];
  const people = new Map();
  form.responses.forEach((response) => {
    const name = koordRevCleanName(response.name);
    const key = koordRevNameKey(name) || response.id;
    people.set(key, {
      key,
      name: name || 'Uden navn',
      picked: response.areas,
      areas: [],   // the area boxes this person is in: [{section, member}]
      offered: [], // areas ticked in the form without being in the box
    });
  });
  return [...people.values()];
}

function koordRevIsPool(scene) {
  return /^pool/.test(scene.id || ''); // Manus's act for what isn't placed yet
}

const KOORD_REV_ROLE_CATEGORIES = ['Instruktør', 'Koreograf', 'Skuespil', 'Sang/Rap', 'Dans', 'Kor', 'Statist', 'Ninja'];

// Everybody in Manus with a role that `test` accepts. Roles are read like
// ninjasOnStage() does: tags first, then the category, then a raw script
// code (from before Manus), where I = Instruktør and Y = Koreograf.
function koordRevWithRole(test) {
  const placeholders = new Set(koordRevLive.cast.filter(castIsPlaceholder).map((c) => c.name));
  const names = new Set();
  koordRevLive.scenes.filter((scene) => !koordRevIsPool(scene)).forEach((scene) => (scene.cast || []).forEach((member) => {
    const name = String(member.name || '').trim();
    if (!name || placeholders.has(name) || castIsPlaceholder({ name })) return;
    const role = String(member.role || '').trim();
    const isCode = !KOORD_REV_ROLE_CATEGORIES.includes(role);
    const roles = (member.tags && member.tags.length) ? member.tags
      : [isCode && role.includes('I') ? 'Instruktør' : isCode && role.toUpperCase().includes('Y') ? 'Koreograf' : role];
    if (roles.some(test)) names.add(name);
  }));
  return [...names].map((name) => ({ name }));
}

// "Anna '24, Bo '22 og Test '24" → names with the year they wrote it
// as a note. The apostrophe ends up on either side of the number.
function koordRevAuthors() {
  const found = new Map();
  koordRevLive.scenes.filter((scene) => !koordRevIsPool(scene)).forEach((scene) => {
    String(scene.writtenBy || '').split(/\s*(?:,|\\?&|\bog\b)\s*/).forEach((text) => {
      const [, name, year] = /^(.*?)[\s'’`´]*(\d{2})?['’`´]?\s*$/.exec(text.trim()) || [];
      if (!name) return;
      const note = year ? `'${year}` : '';
      found.set(`${name} ${note}`, { name, note });
    });
  });
  return [...found.values()];
}

// The names on Forsidens Bosser under one of its lines.
function koordRevBosses(role) {
  const wanted = koordRevNameKey(role);
  const line = wanted && (koordRevLive.bosser || []).find((r) => koordRevNameKey(r.role) === wanted);
  return line ? line.names.split(/\s*(?:,|&|\bog\b)\s*/).filter(Boolean).map((name) => ({ name })) : [];
}

function koordRevSourceNames(section) {
  switch (section.source) {
    case 'forside': return koordRevBosses(section.boss);
    case 'cast': return koordRevWithRole((role) => role && role !== 'Instruktør' && role !== 'Koreograf');
    case 'instruktoer': return koordRevWithRole((role) => role === 'Instruktør');
    case 'koreograf': return koordRevWithRole((role) => role === 'Koreograf');
    case 'sangboss': return koordRevLive.cast.filter((c) => c.sangboss).map(({ name }) => ({ name }));
    case 'forfattere': return koordRevAuthors();
    case 'band': return koordRevLive.band;
    case 'rekvisit': return koordRevLive.rekvisit;
    default: return []; // 'manuel', and 'form' is added by koordRevLines
  }
}

// One area's lines: every name from its source, its bosses and the ones typed
// in here, each with what is saved on it (`entry`). The same person can have
// more than one ("Anna" in Rekvisitten, the full name on Forsiden).
function koordRevLines(section, ticked) {
  const saved = new Map(section.people.map((p) => [p.id, p]));
  const lines = [];
  const add = (from, list) => list.forEach(({ name, note = '', person = null }) => {
    const clean = koordRevCleanName(name);
    if (!clean) return;
    const id = koordFraCastRowId(clean);
    lines.push({ from, id, name: clean, note, person, entry: saved.get(id) || null, boss: from === 'boss' });
  });
  add('source', koordRevSourceNames(section));
  if (section.source === 'form') add('source', ticked.map((person) => ({ name: person.name, person })));
  if (section.source !== 'forside') add('boss', koordRevBosses(section.boss));
  section.people.filter((p) => p.manual && koordRevCleanName(p.name)).forEach((entry) => {
    lines.push({ from: 'manual', id: entry.id, name: koordRevCleanName(entry.name), note: '', person: null, entry, boss: false });
  });
  return lines;
}

// Finds the sign-up behind each line. Looked for among the ones who ticked
// the area first: "Bo" in Bandet is the Bo who signed up for the band.
// When more than one still fits, a list's other names can settle it: with
// "Anna Testesen" on it too, "Anna" is the other Anna. `byHand` are the
// links made by hand in any area, by name.
function koordRevMatchLines(lines, ticked, signedUp, byHand) {
  let open = lines.filter((line) => {
    if (line.person) return false;
    if (!line.entry || typeof line.entry.link !== 'string') return true;
    // Linked by hand. '' = has not signed up, so it isn't guessed either.
    line.linked = true;
    line.person = signedUp.find((p) => p.key === koordRevNameKey(line.entry.link)) || null;
    return false;
  });
  const settle = (find) => {
    open = open.filter((line) => !(line.person = find(line)));
  };
  settle((line) => koordRevFindPerson(line.name, ticked) || koordRevFindPerson(line.name, signedUp));
  for (let before = -1; open.length && before !== open.length;) {
    before = open.length;
    settle((line) => {
      const taken = new Set(lines.filter((l) => l.from === line.from && l.person).map((l) => l.person));
      const left = (pool) => pool.filter((p) => !taken.has(p));
      return koordRevFindPerson(line.name, left(ticked)) || koordRevFindPerson(line.name, left(signedUp));
    });
  }
  settle((line) => byHand.get(koordRevNameKey(line.name)) || null);
}

// Everything the tab shows:
//   signedUp   everybody in the form
//   strays     the names that are only on a list
//   areas      per section: `members` ({person, lines, boss, note, autoNote}),
//              `offers` (ticked the area, but aren't in it) and `hidden`
//              ({name, lines}, taken out with ✕)
//   connected  whether there is a form to compare the names with
function koordRevBuildModel() {
  const { sections } = koordRevDraft;
  const signedUp = koordRevSignedUp();
  const strays = [];
  const byHand = new Map();
  sections.forEach((section) => section.people.forEach((p) => {
    const person = p.link && signedUp.find((x) => x.key === koordRevNameKey(p.link));
    if (person) byHand.set(koordRevNameKey(p.name), person);
  }));

  // Two lists' names for somebody who hasn't signed up are only taken for the
  // same person when both have a last name, or are written the same way.
  function stray(name) {
    const key = koordRevNameKey(name);
    const tokens = koordRevTokens(name);
    let person = strays.find((p) => p.key === key || (tokens.length > 1 && p.tokens.length > 1 && koordRevNamesFit(tokens, p.tokens)));
    if (!person) {
      person = { key, tokens, name, stray: true, picked: [], areas: [], offered: [] };
      strays.push(person);
    } else if (tokens.length > person.tokens.length) {
      Object.assign(person, { key, tokens, name }); // the fullest way it's written
    }
    return person;
  }

  const areas = sections.map((section) => {
    const ticked = signedUp.filter((p) => p.picked.some((option) => section.options.includes(option)));
    const lines = koordRevLines(section, ticked);
    koordRevMatchLines(lines, ticked, signedUp, byHand);

    const members = new Map();
    const hidden = new Map();
    const collect = (map, key, line, start) => {
      if (!map.has(key)) map.set(key, { ...start, lines: [] });
      map.get(key).lines.push(line);
    };
    lines.forEach((line) => {
      if (line.entry && line.entry.hidden) {
        collect(hidden, line.person || koordRevNameKey(line.name), line, { name: (line.person || line).name });
        return;
      }
      const person = line.person || stray(line.name);
      collect(members, person, line, { person });
    });
    // Nothing to offer about somebody who was taken out of the box.
    const offers = [];
    if (section.source !== 'form') {
      ticked.filter((p) => !members.has(p) && !hidden.has(p)).forEach((person) => {
        const entry = section.people.find((p) => p.id === koordRevOfferId(person));
        if (entry && entry.hidden) hidden.set(person, { name: person.name, lines: [{ entry }] });
        else offers.push(person);
      });
    }

    const byName = (a, b) => a.name.localeCompare(b.name, 'da', { sensitivity: 'base' });
    const distinct = (list) => [...new Set(list.filter(Boolean))].join(', ');
    const list = [...members.values()].map((member) => ({
      ...member,
      boss: member.lines.some((line) => line.boss),
      note: distinct(member.lines.map((line) => line.entry && (line.entry.note || '').trim())),
      autoNote: distinct(member.lines.map((line) => line.note)),
    })).sort((a, b) => (b.boss - a.boss) || byName(a.person, b.person));
    list.forEach((member) => member.person.areas.push({ section, member }));
    offers.forEach((person) => person.offered.push(section));
    return { section, members: list, offers: offers.sort(byName), hidden: [...hidden.values()].sort(byName) };
  });

  return { signedUp, strays, areas, connected: Boolean(koordRevDraft.connection && koordRevLive.form) };
}

// An offer that was taken away has its own id, so it doesn't also hide the
// person if Bandet or Manus puts them on the list later.
function koordRevOfferId(person) {
  return `o${koordFraCastRowId(person.name)}`;
}

// What is saved on a line's name, made if there is nothing yet.
function koordRevEntry(section, line) {
  let entry = section.people.find((p) => p.id === line.id);
  if (!entry) {
    entry = { id: line.id, name: line.name };
    section.people.push(entry);
  }
  return entry;
}

function koordRevAddByHand(section, name) {
  const entry = { id: koordLoginNewId(), name, manual: true };
  section.people.push(entry);
  return entry;
}

// ── The tab ──────────────────────────────────────────────────

function renderRevysterTab(container) {
  const options = koordLokRevyOptions();
  if (koordRevFolder === null || !options.some((o) => o.value === koordRevFolder)) {
    koordRevFolder = koordLokInitialFolder(options, KOORD_REV_REVY_KEY);
    koordRevDraft = null;
  }
  const card = el('section', 'card koord-rev-card');
  card.id = 'koord-rev-card';
  const list = el('section', 'card koord-rev-list-card');
  list.id = 'koord-rev-list-card';
  container.append(card, list);
  koordRevRender();
  if (options.length) koordRevLoad();
}

function koordRevRender() {
  const card = document.getElementById('koord-rev-card');
  const listCard = document.getElementById('koord-rev-list-card');
  if (!card || !listCard) return;
  const model = koordRevDraft ? koordRevBuildModel() : null;
  listCard.hidden = !model;
  koordRevRenderAreas(card, model);
  if (model) koordRevRenderList(listCard, model);
}

function koordRevRenderAreas(card, model) {
  card.textContent = '';
  const options = koordLokRevyOptions();
  const head = el('div', 'koord-rev-head');
  head.appendChild(el('h2', null, 'Revyster'));
  if (options.length) {
    const picker = el('div', 'koord-mp-plan-picker');
    picker.appendChild(el('span', 'koord-mp-plan-picker-label', 'Viser for:'));
    const dd = siteCreateDropdownField(options.map(({ value, label }) => ({ value, label })), koordRevFolder);
    dd.classList.add('site-toolbar-control');
    dd.setAttribute('aria-label', 'Revy');
    dd.addEventListener('change', () => koordRevSwitchRevy(dd.value));
    picker.appendChild(dd);
    if (model) picker.appendChild(siteEditToggle(koordRevEditing, koordRevToggleEditing, { editLabel: 'Rediger områderne' }));
    head.appendChild(picker);
  }
  card.appendChild(head);

  if (!model) {
    card.appendChild(el('p', 'koord-lok-empty', !options.length ? 'Der er ingen revyer endnu. Start en ny revy under Arkivering.'
      : koordRevLoadError || 'Henter...'));
    if (koordRevLoadError && !siteIsFileProtocol()) {
      const retry = el('button', 'btn-small', 'Prøv igen');
      retry.type = 'button';
      retry.addEventListener('click', () => { koordRevLoadError = null; koordRevRender(); koordRevLoad(); });
      card.appendChild(retry);
    }
    return;
  }

  const top = el('div', 'koord-lok-top');
  top.append(koordRevIntro(model), koordRevConnectionLine());
  card.appendChild(top);

  const areas = el('div', 'koord-rev-areas' + (koordRevEditing ? ' koord-rev-editing' : ''));
  model.areas.forEach((area) => areas.appendChild(koordRevBuildArea(area, model)));
  card.appendChild(areas);

  if (koordRevEditing) {
    const addRow = el('div', 'koord-rev-add-area');
    const add = koordLokAddPlus('Nyt område', () => koordRevOpenSectionModal(null));
    add.classList.add('site-add-center');
    addRow.appendChild(add);
    // Dropping an area here moves it to the end.
    koordWireDropHighlight(addRow, () => koordRevDropSection(null));
    card.appendChild(addRow);
  }

  const saveBar = el('div', 'koord-mp-save-bar koord-lok-save-bar');
  const status = el('span', 'site-save-status koord-mp-save-status');
  status.id = 'koord-rev-save-status';
  saveBar.appendChild(status);
  card.appendChild(saveBar);
  koordRevPaintSaveStatus();
}

function koordRevIntro(model) {
  const intro = el('p', 'koord-lok-hint');
  if (!model.connected) {
    intro.textContent = koordRevDraft.connection
      ? 'Den tilmeldingsformular, der var forbundet, er blevet slettet i Formularer.'
      : 'Forbind til revyens tilmeldingsformular for at få alle tilmeldte med og se, hvem der mangler at tilmelde sig.';
    return intro;
  }
  intro.textContent = `${model.signedUp.length} ${model.signedUp.length === 1 ? 'person har' : 'personer har'} tilmeldt sig. Klik på et navn for at se områder eller rette, hvem det er.`;
  if (model.strays.length) {
    intro.append(' ', el('span', 'koord-rev-stray', 'Røde navne'), ' står på en liste, men blev ikke fundet i tilmeldingen.');
  }
  return intro;
}

function koordRevConnectionLine() {
  const conn = koordRevDraft.connection;
  const row = el('div', 'koord-fra-connection');
  const title = conn && ((koordRevLive.form && koordRevLive.form.title) || conn.formTitle || 'formular');
  const text = el('span', 'koord-fra-connection-text', conn ? `Forbundet til: ${title}` : 'Ikke forbundet til en formular');
  if (conn) text.title = title;
  row.appendChild(text);
  const btn = el('button', 'btn-small', conn ? 'Skift' : 'Forbind');
  btn.type = 'button';
  btn.addEventListener('click', koordRevOpenConnectModal);
  row.appendChild(btn);
  return row;
}

function koordRevToggleEditing() {
  koordRevEditing = !koordRevEditing;
  if (!koordRevEditing) {
    // Lines that were added but never got a name.
    koordRevDraft.sections.forEach((s) => { s.people = s.people.filter((p) => (p.name || '').trim()); });
  }
  koordRevRender();
}

function koordRevDropSection(before) {
  if (!koordRevDragSection || koordRevDragSection === before) return;
  koordMoveDraftItem(koordRevDraft.sections, koordRevDragSection, before, koordRevRender);
  koordRevChanged();
}

// ── One area ─────────────────────────────────────────────────

function koordRevBuildArea(area, model) {
  const { section, members, offers, hidden } = area;
  const box = el('section', 'koord-rev-area');
  box.dataset.sectionId = section.id;

  const head = el('div', 'koord-rev-area-head');
  if (koordRevEditing) {
    // Only the handle is draggable, so the fields keep normal text selection.
    const handle = el('span', 'boss-manage-drag-handle', '⠿');
    handle.title = 'Træk for at flytte';
    handle.draggable = true;
    handle.addEventListener('dragstart', (e) => {
      koordRevDragSection = section;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', section.id);
      const ghost = koordMpGetDragImageEl();
      ghost.replaceChildren(el('div', 'koord-mp-drag-image-line', section.title));
      e.dataTransfer.setDragImage(ghost, 12, 16);
    });
    handle.addEventListener('dragend', () => { koordRevDragSection = null; });
    head.appendChild(handle);
    koordWireDropHighlight(box, () => koordRevDropSection(section));
  }
  const title = el('h3', 'koord-rev-area-title', section.title);
  title.append(' ', el('span', 'koord-rev-count', `(${members.length})`));
  head.appendChild(title);
  if (koordRevEditing) {
    const edit = el('button', 'btn-small', 'Rediger');
    edit.type = 'button';
    edit.setAttribute('aria-label', `Rediger ${section.title}`);
    edit.addEventListener('click', () => koordRevOpenSectionModal(section));
    head.appendChild(edit);
  } else {
    const source = koordRevSource(section.source);
    if (source.page) {
      const link = el('a', 'koord-rev-place', source.place);
      link.href = sitePageUrl(SITE_PAGES.find((p) => p.href === source.page));
      link.title = `Navnene kommer fra ${source.label}`;
      head.appendChild(link);
    }
  }
  box.appendChild(head);

  const list = el('ul', 'koord-rev-people');
  members.forEach((member) => list.appendChild(koordRevBuildMember(section, member, model)));
  if (koordRevEditing) {
    section.people.filter((p) => p.manual && !koordRevCleanName(p.name))
      .forEach((entry) => list.appendChild(koordRevBuildNewLine(section, entry, model)));
  }
  if (list.childElementCount) box.appendChild(list);
  else if (!offers.length) box.appendChild(el('p', 'koord-rev-none', koordRevEmptyText(section)));

  if (offers.length) box.appendChild(koordRevBuildOffers(section, offers, members.length));
  if (koordRevEditing) {
    hidden.forEach((item) => {
      const row = el('div', 'koord-rev-row koord-rev-hidden');
      row.appendChild(el('span', 'koord-rev-hidden-name', item.name));
      row.appendChild(koordRevSmallBtn('Vis igen', `Vis ${item.name} igen`, () => {
        item.lines.forEach((line) => { delete line.entry.hidden; });
        koordRevChanged();
        koordRevRender();
      }));
      box.appendChild(row);
    });
    const add = koordLokAddPlus(`Tilføj et navn til ${section.title}`, () => koordRevAddLine(section));
    add.classList.add('site-add-center');
    box.appendChild(add);
  }
  return box;
}

function koordRevEmptyText(section) {
  if (section.source === 'forside' && koordRevLive.bosser === null) return 'Bosserne er ikke gemt for denne revy.';
  if (section.source === 'form' && !koordRevDraft.connection) return 'Kommer fra tilmeldingen, når den er forbundet.';
  return 'Ingen endnu';
}

function koordRevSmallBtn(label, title, onClick) {
  const btn = el('button', 'btn-small', label);
  btn.type = 'button';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.addEventListener('click', onClick);
  return btn;
}

function koordRevNameBtn(person, model, section) {
  const btn = el('button', 'koord-rev-name', person.name);
  btn.type = 'button';
  if (person.stray && model.connected) {
    btn.classList.add('koord-rev-stray');
    btn.title = 'Ikke fundet i tilmeldingen';
    btn.setAttribute('aria-label', `${person.name}, ikke fundet i tilmeldingen`);
  }
  btn.addEventListener('click', () => koordRevOpenPerson(person, model, section));
  return btn;
}

function koordRevBuildMember(section, member, model) {
  const row = el('li', 'koord-rev-row');
  row.appendChild(koordRevNameBtn(member.person, model, section));
  if (member.boss) row.appendChild(el('span', 'koord-rev-boss', 'Boss'));

  if (!koordRevEditing) {
    const note = member.note || member.autoNote;
    if (note) row.appendChild(el('span', 'koord-rev-note', note));
    return row;
  }

  // A note typed here replaces the one from the source (the instrument from
  // Bandet), which stays as the placeholder.
  const target = member.lines.find((line) => line.entry && line.entry.note) || member.lines[0];
  const note = document.createElement('input');
  note.type = 'text';
  note.className = 'site-inline-field koord-rev-note-input';
  note.maxLength = 200;
  note.value = member.note;
  note.placeholder = member.autoNote || 'Note';
  note.setAttribute('aria-label', `Note til ${member.person.name}`);
  note.addEventListener('input', () => {
    member.lines.forEach((line) => { if (line.entry) delete line.entry.note; });
    target.entry = koordRevEntry(section, target);
    target.entry.note = note.value;
    koordRevChanged();
  });
  row.appendChild(note);

  const remove = koordLokRemoveBtn(`Fjern ${member.person.name} fra ${section.title}`, () => {
    // A name typed in here is deleted. One from elsewhere would come back by
    // itself, so it is marked instead.
    member.lines.forEach((line) => {
      if (line.from === 'manual') section.people = section.people.filter((p) => p !== line.entry);
      else koordRevEntry(section, line).hidden = true;
    });
    koordRevChanged();
    koordRevRender();
  });
  remove.classList.add('site-icon-btn-sm');
  remove.setAttribute('aria-label', remove.title);
  row.appendChild(remove);
  return row;
}

// Ticked the area in the form, but isn't on its list. Early on that is
// everybody, as Bandet and Manus aren't filled in yet.
function koordRevBuildOffers(section, offers, memberCount) {
  const wrap = el('div', 'koord-rev-offers');
  wrap.appendChild(el('div', 'koord-rev-offers-title', memberCount ? 'Har også meldt sig' : 'Har meldt sig'));
  const list = el('ul', 'koord-rev-people');
  offers.forEach((person) => {
    const row = el('li', 'koord-rev-row');
    row.appendChild(koordRevNameBtn(person, { connected: true }, section));
    if (koordRevEditing) {
      const add = koordLokAddPlus(`Sæt ${person.name} på listen`, () => {
        koordRevAddByHand(section, person.name);
        koordRevChanged();
        koordRevRender();
      });
      const remove = koordLokRemoveBtn(`Skjul ${person.name}`, () => {
        koordRevEntry(section, { id: koordRevOfferId(person), name: person.name }).hidden = true;
        koordRevChanged();
        koordRevRender();
      });
      remove.classList.add('site-icon-btn-sm');
      remove.setAttribute('aria-label', remove.title);
      row.append(add, remove);
    }
    list.appendChild(row);
  });
  wrap.appendChild(list);
  return wrap;
}

function koordRevAddLine(section) {
  // One empty line at a time.
  let entry = section.people.find((p) => p.manual && !koordRevCleanName(p.name));
  if (!entry) entry = koordRevAddByHand(section, '');
  koordRevRender();
  document.querySelector(`#koord-rev-card [data-entry-id="${entry.id}"]`)?.focus();
}

// The line behind an area's "+". It becomes an ordinary one at the next
// redraw: Enter goes on to another new line, and so does picking a name.
function koordRevBuildNewLine(section, entry, model) {
  const row = el('li', 'koord-rev-row');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'site-inline-field koord-rev-new-name';
  input.maxLength = 200;
  input.placeholder = 'Navn';
  input.dataset.entryId = entry.id;
  input.setAttribute('aria-label', `Nyt navn i ${section.title}`);
  input.value = entry.name;
  const store = () => { entry.name = input.value; koordRevChanged(); };
  input.addEventListener('input', store);
  koordRevWireSuggestions(input, () => {
    const taken = new Set(model.areas.find((a) => a.section === section).members.map((m) => m.person));
    return model.signedUp.filter((p) => !taken.has(p)).map((p) => p.name);
  }, () => { store(); koordRevAddLine(section); });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || !koordRevCleanName(input.value)) return;
    e.preventDefault();
    koordRevAddLine(section);
  });
  row.appendChild(input);
  row.appendChild(koordLokRemoveBtn('Fjern linje', () => {
    section.people = section.people.filter((p) => p !== entry);
    koordRevChanged();
    koordRevRender();
  }));
  return row;
}

// Names from the sign-up while one is typed (a cut-down ninjasWireSuggestions()).
function koordRevWireSuggestions(input, getNames, onPick) {
  let rows = [];
  let active = -1;
  function close() {
    if (siteFieldPopupAnchor === input) siteCloseFieldPopup();
    rows = [];
    active = -1;
  }
  function pick(name) {
    close();
    input.value = name;
    onPick();
  }
  function open() {
    const typed = koordRevNameKey(input.value);
    const names = typed ? getNames().filter((name) => koordRevNameKey(name).includes(typed)).slice(0, 8) : [];
    if (!names.length) { close(); return; }
    const pop = el('div', 'site-field-pop site-dd-pop');
    // Keeps the focus in the field.
    pop.addEventListener('mousedown', (e) => e.preventDefault());
    rows = names.map((name) => {
      const row = el('button', 'site-list-row', name);
      row.type = 'button';
      row.tabIndex = -1;
      row.addEventListener('click', () => pick(name));
      pop.appendChild(row);
      return row;
    });
    active = -1;
    siteOpenFieldPopup(input, pop);
  }
  input.addEventListener('input', open);
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (e) => {
    if (!rows.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : rows.length - (active < 0 ? 0 : 1))) % rows.length;
      rows.forEach((row, i) => row.classList.toggle('site-list-selected', i === active));
      rows[active].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && active >= 0) {
      e.preventDefault();
      e.stopImmediatePropagation(); // not also the field's own Enter
      pick(rows[active].textContent);
    }
  });
}

// `section` = null makes a new area.
function koordRevOpenSectionModal(section) {
  const { modal, form, error, actions, close } = siteOpenModalWithClose(section ? 'Rediger område' : 'Nyt område');
  modal.classList.add('koord-rev-section-modal');

  const title = document.createElement('input');
  title.type = 'text';
  title.maxLength = 100;
  title.value = section ? section.title : '';
  title.placeholder = 'fx Film';
  form.appendChild(siteEditField('Titel', title));

  const source = siteCreateDropdownField(KOORD_REV_SOURCES.map(({ value, label }) => ({ value, label })),
    section ? section.source : 'manuel');
  form.appendChild(siteEditField('Navnene kommer fra', source));

  // The lines on Forsiden now, plus the saved one if it's no longer there.
  const roles = (koordRevLive.bosser || []).map((r) => r.role).filter(Boolean);
  const saved = section ? section.boss : '';
  const current = roles.find((role) => koordRevNameKey(role) === koordRevNameKey(saved)) || saved;
  const roleOptions = [{ value: '', label: 'Ingen' }, ...roles.map((role) => ({ value: role, label: role }))];
  if (current && !roles.includes(current)) roleOptions.push({ value: current, label: `${current} (står ikke på Forsiden)` });
  const boss = siteCreateDropdownField(roleOptions, current);
  form.appendChild(siteEditField('Bosser fra Forsiden', boss));
  form.appendChild(el('p', 'koord-lok-hint',
    'Bosserne kommer øverst og bliver markeret, også hvis de ikke står i den liste, navnene kommer fra. Du kan altid skrive flere navne ind selv.'));

  if (section) {
    const del = koordPillBtn('Slet', 'site-btn-danger');
    del.addEventListener('click', () => {
      koordMpDeleteConfirm(`Slet "${section.title}"?`, 'Navne og noter, der er skrevet ind her, bliver også slettet.', () => {
        close();
        koordRevDraft.sections = koordRevDraft.sections.filter((s) => s.id !== section.id);
        koordRevChanged();
        koordRevRender();
      });
    });
    actions.appendChild(del);
  }
  const save = koordPillBtn('Gem', 'site-btn-success');
  save.addEventListener('click', () => {
    const text = title.value.replace(/\s+/g, ' ').trim();
    if (!text) { error.textContent = 'Skriv en titel.'; return; }
    if (source.value === 'forside' && !boss.value) {
      error.textContent = 'Vælg, hvilke bosser fra Forsiden det er.';
      return;
    }
    // Looked up again: a save may have swapped the draft meanwhile.
    let target = section && koordRevDraft.sections.find((s) => s.id === section.id);
    if (!target) {
      target = { id: koordLoginNewId(), options: [], people: [] };
      koordRevDraft.sections.push(target);
    }
    Object.assign(target, { title: text, source: source.value, boss: boss.value });
    close();
    koordRevChanged();
    koordRevRender();
  });
  actions.appendChild(save);
  if (!section) title.focus();
}

// ── Everybody ────────────────────────────────────────────────

function koordRevRenderList(card, model) {
  const hadSearch = document.activeElement && document.activeElement.id === 'koord-rev-search';
  card.textContent = '';
  const people = [...model.signedUp, ...model.strays]
    .sort((a, b) => a.name.localeCompare(b.name, 'da', { sensitivity: 'base' }));
  const body = koordCollapsibleCard(card, `Alle revyster (${people.length})`, KOORD_REV_LIST_COLLAPSED_KEY);
  if (!people.length) {
    body.appendChild(el('p', 'koord-lok-empty', 'Ingen endnu'));
    return;
  }

  const filters = [{ key: 'alle', label: 'Alle', test: () => true }];
  if (model.connected) {
    filters.push({ key: 'mangler', label: 'Ikke tilmeldt', test: (p) => p.stray },
      { key: 'uden', label: 'Uden område', test: (p) => !p.areas.length });
  }
  if (!filters.some((f) => f.key === koordRevFilter)) koordRevFilter = 'alle';

  const bar = el('div', 'koord-rev-list-bar');
  const search = document.createElement('input');
  search.type = 'search';
  search.id = 'koord-rev-search';
  search.className = 'koord-rev-search';
  search.placeholder = 'Søg...';
  search.setAttribute('aria-label', 'Søg i revysterne');
  search.value = koordRevQuery;
  bar.appendChild(search);
  if (filters.length > 1) {
    const segmented = el('div', 'site-segmented');
    filters.forEach((filter) => {
      const btn = el('button', filter.key === koordRevFilter ? 'active' : null, filter.label);
      btn.type = 'button';
      btn.appendChild(el('span', 'koord-rev-filter-count', `(${people.filter(filter.test).length})`));
      btn.addEventListener('click', () => { koordRevFilter = filter.key; koordRevRender(); });
      segmented.appendChild(btn);
    });
    bar.appendChild(segmented);
  }
  body.appendChild(bar);

  const wrap = el('div', 'koord-lok-table-wrap');
  const table = el('table', 'site-sheet site-sheet-lines site-sheet-unpin koord-rev-table');
  const thead = el('thead');
  const headRow = el('tr');
  headRow.append(el('th', 'koord-rev-col-name', 'Navn'), el('th', null, 'Områder'));
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = el('tbody');
  const shown = people.filter(filters.find((f) => f.key === koordRevFilter).test).map((person) => {
    const tr = el('tr');
    const name = el('td', 'koord-rev-col-name');
    name.appendChild(koordRevNameBtn(person, model, null));
    const areas = el('td', null, person.areas.map(({ section }) => section.title).join(', '));
    if (person.offered.length) {
      areas.append(person.areas.length ? ', ' : '',
        el('span', 'koord-rev-offered', `${person.offered.map((s) => s.title).join(', ')} (kun meldt sig)`));
    }
    tr.append(name, areas);
    tbody.appendChild(tr);
    return { tr, text: tr.textContent.toLowerCase() };
  });
  table.appendChild(tbody);
  wrap.appendChild(table);
  body.appendChild(wrap);
  const none = el('p', 'koord-lok-empty', 'Ingen passer.');
  body.appendChild(none);

  // Filtered in place, so the search field keeps its focus.
  const apply = () => {
    const words = koordRevQuery.trim().toLowerCase().split(/\s+/);
    shown.forEach(({ tr, text }) => { tr.hidden = !words.every((word) => text.includes(word)); });
    none.hidden = shown.some(({ tr }) => !tr.hidden);
    wrap.hidden = !none.hidden;
    siteScheduleStickyHeads();
  };
  search.addEventListener('input', () => { koordRevQuery = search.value; apply(); });
  apply();
  siteStickyHead(thead);
  if (hadSearch) search.focus();
}

// One person's areas and, for a name from one of the lists, whose sign-up it is.
// What they answered in the form is only in Formularer. `section` is
// the area it was opened from; from the list below it's all of theirs.
function koordRevOpenPerson(person, model, section) {
  const { modal, form, close } = siteOpenModalWithClose(person.name);
  modal.classList.add('koord-rev-person-modal');

  const areas = el('ul', 'koord-rev-people');
  const addArea = (title, isBoss, ...notes) => {
    const row = el('li', 'koord-rev-row');
    row.appendChild(el('span', null, title));
    if (isBoss) row.appendChild(el('span', 'koord-rev-boss', 'Boss'));
    const note = notes.filter(Boolean).join(', ');
    if (note) row.appendChild(el('span', 'koord-rev-note', note));
    areas.appendChild(row);
  };
  person.areas.forEach(({ section: s, member }) => {
    const other = [...new Set(member.lines.map((line) => line.name))].filter((name) => name !== person.name);
    addArea(s.title, member.boss, member.note || member.autoNote,
      other.length ? `skrevet som ${other.map((n) => `"${n}"`).join(' og ')}` : '');
  });
  person.offered.forEach((s) => addArea(s.title, false, 'har meldt sig, men står ikke på listen'));
  form.append(el('h3', 'koord-rev-person-title', 'Områder'),
    areas.childElementCount ? areas : el('p', 'koord-lok-hint', 'Ingen endnu'));

  // Not for a name that comes from the form itself.
  const lines = person.areas.filter((a) => !section || a.section === section)
    .flatMap(({ section: s, member }) => member.lines.map((line) => ({ section: s, line })))
    .filter(({ line }) => !(line.from === 'source' && line.person && line.name === person.name));
  if (model.connected && lines.length) {
    const names = model.signedUp.map((p) => p.name).sort((a, b) => a.localeCompare(b, 'da', { sensitivity: 'base' }));
    // Nobody was found, or more than one could be it: null until it's picked.
    const unknown = person.stray && !lines.every(({ line }) => line.linked);
    const NOBODY = '-';
    const picker = siteCreateDropdownField(
      [{ value: NOBODY, label: 'Har ikke tilmeldt sig' }, ...names.map((name) => ({ value: name, label: name }))],
      unknown ? null : person.stray ? NOBODY : person.name, 'Ikke fundet. Vælg, hvem det er');
    picker.addEventListener('change', () => {
      lines.forEach(({ section: s, line }) => {
        // Looked up again: a save may have swapped the draft meanwhile.
        const live = koordRevDraft.sections.find((x) => x.id === s.id);
        if (live) koordRevEntry(live, line).link = picker.value === NOBODY ? '' : picker.value;
      });
      close();
      koordRevChanged();
      koordRevRender();
    });
    form.appendChild(siteEditField('Tilmelding', picker));
  }

}

// ── Connecting the sign-up form ──────────────────────────────

async function koordRevOpenConnectModal() {
  const { modal, form, error, actions, close } = siteOpenModalWithClose('Forbind til tilmeldingsformular');
  modal.classList.add('site-modal-md', 'koord-fra-connect-modal');
  const conn = koordRevDraft.connection;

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
  const year = Number((/\d{4}/.exec(koordRevFolder) || [])[0]);
  const signUps = forms.filter((f) => /tilmeld/i.test(f.title || ''));
  const initial = forms.find((f) => conn && f.id === conn.formId)
    || signUps.find((f) => f.productionYear === year) || signUps[0] || forms[0];
  const formPicker = siteCreateDropdownField(
    forms.map((f) => ({ value: f.id, label: `${f.title || '(uden titel)'} (${f.responseCount} svar)` })), initial.id);
  form.appendChild(siteEditField('Formular', formPicker));
  const mount = el('div');
  form.appendChild(mount);
  let chosen = null; // reads the fields of the form on screen: () => ({connection, options: {answer: section id}})

  async function loadForm(formId) {
    chosen = null;
    error.textContent = '';
    mount.replaceChildren(el('p', 'koord-lok-hint', 'Indlæser felter…'));
    const read = await koordBudgetApi('koord_revyster_fields', { formId });
    if (formPicker.value !== formId) return; // switched meanwhile
    mount.replaceChildren();
    if (!read.ok) {
      error.textContent = read.message || 'Kunne ikke hente formularen.';
      return;
    }
    const fields = read.data.fields.filter((f) => f.id);
    if (!fields.length) {
      mount.appendChild(el('p', 'koord-lok-hint', 'Formularen har ingen felter.'));
      return;
    }
    const same = conn && conn.formId === formId ? conn : null;
    const choices = fields.map((f) => ({ value: f.id, label: f.label || '(uden titel)' }));
    const known = (id) => fields.some((f) => f.id === id);
    const guess = (re, list = fields) => (list.find((f) => re.test(f.label || '')) || {}).id;

    const nameField = siteCreateDropdownField(choices, same && known(same.nameField) ? same.nameField : guess(/navn/i) || fields[0].id);
    mount.appendChild(siteEditField('Navn-felt', nameField));
    const withChoices = fields.filter((f) => f.type === 'checkboxes' || f.type === 'select');
    const areaField = siteCreateDropdownField(
      [{ value: '', label: 'Intet' }, ...choices.filter((c) => withChoices.some((f) => f.id === c.value))],
      same && (known(same.areaField) || !same.areaField) ? same.areaField
        : guess(/lave i revyen/i, withChoices) || (withChoices.find((f) => f.type === 'checkboxes') || { id: '' }).id);
    mount.appendChild(siteEditField('Felt med, hvad man vil lave', areaField));

    const areasMount = el('div');
    mount.appendChild(areasMount);
    let areaPickers = []; // [{option, picker}]
    function renderAreaPickers() {
      areasMount.replaceChildren();
      areaPickers = [];
      const { options } = fields.find((f) => f.id === areaField.value) || { options: [] };
      if (!options.length) return;
      areasMount.appendChild(el('h3', 'koord-step-heading', 'Svar → områder'));
      areasMount.appendChild(el('p', 'koord-lok-hint', 'Hvilket område hører hvert svar til? Flere svar kan høre til det samme.'));
      const list = el('div', 'koord-fra-map-list');
      const sections = [{ value: '', label: 'Intet område' }, ...koordRevDraft.sections.map((s) => ({ value: s.id, label: s.title }))];
      options.forEach((option) => {
        const row = el('div', 'koord-fra-map-row koord-rev-map-row');
        const label = el('span', 'koord-fra-map-label', option);
        label.title = option;
        const picker = siteCreateDropdownField(sections, koordRevSectionForOption(option));
        picker.setAttribute('aria-label', `Område til "${option}"`);
        row.append(label, picker);
        list.appendChild(row);
        areaPickers.push({ option, picker });
      });
      areasMount.appendChild(list);
    }
    areaField.addEventListener('change', renderAreaPickers);
    renderAreaPickers();

    chosen = () => ({
      connection: {
        formId,
        formTitle: read.data.title,
        nameField: nameField.value,
        areaField: areaField.value,
      },
      options: areaPickers.map(({ option, picker }) => ({ option, sectionId: picker.value })),
    });
  }
  formPicker.addEventListener('change', () => loadForm(formPicker.value));

  // The answers come from the server together with the rest, so a new
  // connection is saved at once and everything read again.
  async function saveConnection(connection, options = []) {
    const before = structuredClone(koordRevDraft);
    koordRevDraft.connection = connection;
    options.forEach(({ option, sectionId }) => koordRevDraft.sections.forEach((section) => {
      section.options = section.options.filter((o) => o !== option);
      if (section.id === sectionId) section.options.push(option);
    }));
    koordRevChanged();
    const result = await koordRevAutosave.flush();
    if (!result.ok) {
      koordRevDraft = before;
      return result;
    }
    koordRevEditing = false;
    koordRevDraft = null;
    await koordRevLoad();
    return result;
  }

  if (conn) {
    const disconnect = koordPillBtn('Fjern', 'site-btn-danger');
    disconnect.addEventListener('click', () => {
      koordMpDeleteConfirm('Fjern forbindelsen?', 'Områder, navne og noter, der er skrevet ind her, bliver ikke slettet. Svarene er stadig i Formularer.', async () => {
        const result = await saveConnection(null);
        if (!result.ok) { error.textContent = result.message || 'Kunne ikke fjerne forbindelsen.'; return; }
        close();
      });
    });
    actions.appendChild(disconnect);
  }
  const connect = koordPillBtn('Forbind', 'site-btn-success');
  connect.addEventListener('click', async () => {
    if (!chosen) return;
    const { connection, options } = chosen();
    connect.disabled = true;
    error.textContent = '';
    const result = await saveConnection(connection, options);
    connect.disabled = false;
    if (!result.ok) { error.textContent = result.message || 'Kunne ikke forbinde.'; return; }
    close();
    siteShowToast('Forbundet');
  });
  actions.appendChild(connect);

  await loadForm(initial.id);
}

// The area an answer already belongs to, else one whose title starts the
// same way ("Rekvisitter" → "Rekvisitter og Kostumer").
function koordRevSectionForOption(option) {
  const { sections } = koordRevDraft;
  const known = sections.find((s) => s.options.includes(option));
  if (known) return known.id;
  const [word = ''] = koordRevTokens(option);
  const alike = word.length > 3 && sections.find((s) => koordRevTokens(s.title).some((t) => t.startsWith(word) || (t.length > 3 && word.startsWith(t))));
  return alike ? alike.id : '';
}
