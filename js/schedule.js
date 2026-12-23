/* =========================================================
   Matematikrevyen – Schedule Tool
   ========================================================= */

'use strict';

// ── State ─────────────────────────────────────────────────
let state = {
  rooms: [],
  slots: [],        // [{ label, startMinutes, endMinutes }]
  slotsConfig: null, // { startTime, endTime, segmentMinutes, gapMinutes } from the last buildGrid() — lets a rebuild tell "config unchanged" (preserve state.slots as-is, including manual edits) from "config changed" (regenerate)
  absentees: [],    // [{ name, start, end }, ...] — start/end in minutes-since-midnight
  // grid[slotIdx][roomIdx] = { sceneId, customCast?, crossedOutCast?, customText?, customName?, pairedSceneIds? } | null (an older save has one pairedSceneId)
  grid: [],
  scenes: [],       // schedulable scenes
  allScenes: [],    // all scenes from JSON
  allCast: [],      // full cast roster (CAST_DATA, or a fresher manus override — see loadScenes())
  title: 'MatRevy Øveplan', // editable heading shown above the grid
};

// ── Custom scenes ─────────────────────────────────────────
// Tool-level utility "scenes" that aren't part of the production's script.
// Kept here (not in data/scenes.json) so they survive being replaced each production.
const SCENEMODE_ID    = 'custom-scenemode';
const REKVISITTEN_ID  = 'custom-rekvisitten';
const CUSTOM_SCENES = [
  { id: SCENEMODE_ID,   name: 'Scenemøde',   actLabel: 'Diverse', schedulable: true, priority: 0, cast: [], custom: true },
  { id: REKVISITTEN_ID, name: 'Rekvisitten', actLabel: 'Diverse', schedulable: true, priority: 0, cast: [], custom: true },
];

// ── Cast role classification (moved from the now-removed import.js — the
// "Rediger Manus" tool this used to serve exclusively) ─────
// Cast role codes get normalized into one of these categories.
const ROLE_CATEGORIES = ['Instruktør', 'Koreograf', 'Skuespil', 'Sang/Rap', 'Dans', 'Kor', 'Statist', 'Ninja'];

// Simple rules that work ~99% of the time, given by the coordinator. Only ever run on a
// raw script code (not an already-classified category — see classifyOrKeep()), and only
// once, at parse time; scenes don't get retroactively reclassified if their type changes later.
// The pattern codes (I/Y/D/K/St/N) are code-shape-only and apply regardless of scene type;
// only the final ambiguous fallback needs to know sketch vs. song (isSong).
function classifyRoleCode(code, isSong, isDans) {
  const raw = code.trim();
  const c = raw.toUpperCase();
  // Case-sensitive: only a literal uppercase "I" counts, so codes like "Ni"
  // (Ninja) aren't caught here just because they contain a lowercase "i".
  if (raw.includes('I')) return 'Instruktør';
  if (c.includes('Y')) return 'Koreograf';
  if (c.startsWith('ST')) return 'Statist';
  if (isSong) {
    if (c.includes('D')) return 'Dans';
    if (c.startsWith('K')) return 'Kor';
    if (c.includes('N')) return 'Ninja';
    return 'Sang/Rap';
  }
  // A sketch combined with a dance number (types includes both 'sketch' and
  // 'dans', e.g. "Første Arbejdsdag") still uses D-coded cast for dancers.
  if (isDans && c.includes('D')) return 'Dans';
  if (c.includes('N')) return 'Ninja';
  return 'Skuespil';
}

function classifyOrKeep(code, isSong, isDans) {
  return ROLE_CATEGORIES.includes(code) ? code : classifyRoleCode(code, isSong, isDans);
}

// ── Scene parts (one per Stjerneark priority) ─────────────
// Stjerneark rates a scene on up to four priorities: Skuespil, Sang,
// Dans and Band. Each one Stjerneark shows becomes its own placeable part
// here, at load time: the Skuespil part keeps the scene's own id and title,
// the others get "<id>::sang" / "::dans" / "::band" and "<title> (Sang)" ….
// Parts of one scene picked together in the picker merge into one placement
// (collapseScenePartGroups). Purely a runtime derivation; data/scenes.json
// and cast.json are untouched.
const SCHED_PARTS = [
  { key: 'skuespil', field: 'prioSkuespil', suffix: '',       label: '' },
  { key: 'sang',     field: 'prioSang',     suffix: '::sang', label: 'Sang' },
  { key: 'dans',     field: 'dansPriority', suffix: '::dans', label: 'Dans' },
  { key: 'band',     field: 'prioBand',     suffix: '::band', label: 'Band' },
];
const SCHED_PRIO_FIELDS = SCHED_PARTS.map(p => p.field);

// cast.json's Sangboss (Manus's Cast list), set in loadScenes(). Joins every
// Sang part by default.
let schedSangbossName = null;

// A cast entry counts as the dance half if it carries a Dans or Koreograf
// tag — checked against the full `tags` array, not just `role`, since `role`
// only ever stores tags[0] (manus.js's manusRowScene()): a cast member
// tagged both Instruktør and Koreograf would be missed here whenever
// Instruktør happened to be tags[0]. Falls back to classifying `role` itself
// for raw script codes with no tags yet (legacy/un-Rollefordeling-touched
// data) — contains a Y (koreograf) or D (danser).
function isDanceCastRole(c) {
  if (Array.isArray(c.tags) && c.tags.length) {
    return c.tags.includes('Dans') || c.tags.includes('Koreograf');
  }
  const r = (c.role || '').trim();
  if (r === 'Dans' || r === 'Koreograf') return true;
  const code = r.toUpperCase();
  return code.includes('Y') || code.includes('D');
}

// A scene is a dance-split candidate if any cast member is dance-classified
// (Dans or Koreograf, per isDanceCastRole above — so a scene with only
// credited dancers and no separate choreographer still qualifies, not just
// one with an explicit Koreograf) rather than checking scene.types for
// 'dans', since nothing in the Manus page's own save path ever adds 'dans'
// to a scene's types.
function isDanceSplitCandidate(scene) {
  return !scene.custom && (scene.cast || []).some(isDanceCastRole);
}

// Which parts a scene has: exactly the fields Stjerneark shows (a shown
// field is saved, as a number or null; a hidden one isn't). A scene saved
// before the four columns has only `priority`/`dansPriority`: Skuespil, plus
// Dans when it has dancers. Skuespil is always there, so every scene keeps
// its own placeable title.
function schedScenePartKeys(scene) {
  if (!SCHED_PRIO_FIELDS.some(f => f in scene)) {
    return isDanceSplitCandidate(scene) ? ['skuespil', 'dans'] : ['skuespil'];
  }
  return SCHED_PARTS.filter(p => p.key === 'skuespil' || p.field in scene).map(p => p.key);
}

// A part's priority: its Stjerneark value 0-3, or null when nothing is
// selected (shown as a grey 0, schedPriorityBadge). Skuespil falls back to
// the old `priority`.
function schedPartPriority(scene, part) {
  let v = scene[part.field];
  if (part.key === 'skuespil' && !('prioSkuespil' in scene)) v = scene.priority;
  return Number.isInteger(v) && v >= 0 && v <= 3 ? v : null;
}

function schedPriorityBadge(priority) {
  const span = document.createElement('span');
  span.className = 'chip-priority ' + (priority == null ? 'prio-none' : `prio-${priority}`);
  span.textContent = priority == null ? '0' : priority;
  if (priority == null) span.title = 'Ingen prioritet valgt i Stjerneark';
  return span;
}

function schedSceneIsSong(scene) {
  return !!(scene.types && scene.types.includes('sang'));
}

// Default cast names of the Skuespil part (minus the dancers when there's
// a Dans part) and the Dans part, never Statist/Ninja. A song's Skuespil
// part is its singers + instruktør; a sketch's everyone else.
function schedMainDefaultNames(scene, cast) {
  const isSong = schedSceneIsSong(scene);
  const isDans = !!(scene.types && scene.types.includes('dans'));
  return cast.filter(c => {
    const category = classifyOrKeep(c.role, isSong, isDans);
    if (category === 'Statist' || category === 'Ninja') return false;
    if (isSong) return category === 'Sang/Rap' || category === 'Kor' || category === 'Instruktør';
    return true;
  }).map(c => c.name);
}

function schedDanceDefaultNames(scene, cast) {
  const isSong = schedSceneIsSong(scene);
  const isDans = !!(scene.types && scene.types.includes('dans'));
  return cast.filter(c => {
    const category = classifyOrKeep(c.role, isSong, isDans);
    return category === 'Dans' || category === 'Koreograf' || category === 'Instruktør';
  }).map(c => c.name);
}

// The scene's instruktører (a tag, or the classified role).
function schedInstructorNames(scene) {
  const isSong = schedSceneIsSong(scene);
  const isDans = !!(scene.types && scene.types.includes('dans'));
  return (scene.cast || []).filter(c =>
    (Array.isArray(c.tags) && c.tags.includes('Instruktør'))
    || classifyOrKeep(c.role, isSong, isDans) === 'Instruktør').map(c => c.name);
}

// Returns the scene's parts in SCHED_PARTS order, adjacent, or the scene
// itself for a custom scene. Each part carries its own priority, its
// default cast (`defaultNames`, read by filteredCastNames) and the ids of
// every part of the scene (`partIds`). The Skuespil part's `cast` is the
// non-dance cast when there's a Dans part, the Dans part's the dancers, as
// before; Sang/Band share the Skuespil part's.
function splitSceneParts(scene) {
  if (scene.custom) return [scene];
  const keys = schedScenePartKeys(scene);
  const hasDans = keys.includes('dans');
  const mainCast = hasDans ? scene.cast.filter(c => !isDanceCastRole(c)) : scene.cast;
  const danceCast = scene.cast.filter(isDanceCastRole);
  const mainNames = schedMainDefaultNames(scene, mainCast);
  const instructors = new Set(schedInstructorNames(scene));
  const unique = names => [...new Set(names)];
  const parts = SCHED_PARTS.filter(p => keys.includes(p.key));
  const partIds = parts.map(p => scene.id + p.suffix);
  return parts.map(p => {
    let cast = mainCast;
    let defaultNames = mainNames;
    if (p.key === 'dans') {
      cast = danceCast;
      defaultNames = schedDanceDefaultNames(scene, danceCast);
    } else if (p.key === 'sang') {
      // The singers and the Sangboss; the instruktør isn't there by default.
      defaultNames = unique([...mainNames.filter(n => !instructors.has(n)), ...(schedSangbossName ? [schedSangbossName] : [])]);
    } else if (p.key === 'band') {
      defaultNames = mainNames.filter(n => !instructors.has(n) && n !== schedSangbossName);
    }
    return {
      ...scene,
      id: scene.id + p.suffix,
      name: p.label ? `${scene.name} (${p.label})` : scene.name,
      title: scene.name,
      cast,
      fullCast: scene.cast,
      defaultNames,
      partKey: p.key,
      partLabel: p.label,
      baseId: scene.id,
      partIds,
      priority: schedPartPriority(scene, p),
      repeat: !!scene.repeat,
    };
  });
}

function applyScenePartSplits(scenes) {
  return scenes.flatMap(splitSceneParts);
}

// The other parts of the same scene (none for a custom scene).
function schedPartSiblingIds(scene) {
  return scene && scene.partIds ? scene.partIds.filter(id => id !== scene.id) : [];
}

// Every scene id a placement covers: its own plus the parts merged into it
// (`pairedSceneIds`; an older saved placement has one `pairedSceneId`).
function schedCellSceneIds(cell) {
  if (!cell) return [];
  const paired = Array.isArray(cell.pairedSceneIds) ? cell.pairedSceneIds
    : cell.pairedSceneId ? [cell.pairedSceneId] : [];
  return [cell.sceneId, ...paired];
}

// A placement's title: the scene's, plus the parts it holds other than
// Skuespil ("Titel (Sang + Band)"). Skuespil + Dans together stays just the
// title, as it always has.
function schedCellName(cell) {
  const scene = getSceneById(cell.sceneId);
  if (!scene) return cell.sceneId;
  if (scene.id === SCENEMODE_ID && cell.customName) return cell.customName;
  const ids = schedCellSceneIds(cell);
  if (ids.length < 2 || !scene.partIds) return scene.name;
  const parts = ids.map(getSceneById).filter(Boolean);
  const keys = parts.map(p => p.partKey);
  if (keys.length === 2 && keys.includes('skuespil') && keys.includes('dans')) return scene.title;
  const labels = SCHED_PARTS.filter(p => p.label && keys.includes(p.key)).map(p => p.label);
  return labels.length ? `${scene.title} (${labels.join(' + ')})` : scene.title;
}

// ── Custom time field ────────────────────────────────────
// Native <input type="time">'s hour/minute segments share one highlight
// color with no way to tell, via CSS, which one is currently being typed
// into — a real, empirically-confirmed WebKit limit (see the removed CSS
// comment this replaces) — and its clock-icon dropdown is unstylable
// OS/browser chrome. This mirrors site-utils.js's siteCreateTimeField/
// siteOpenTimePicker (duplicated rather than loaded — schedule.html
// deliberately doesn't load site-utils.js, see CLAUDE.md) but reuses that
// file's .site-field-combo/.site-field-pop/.site-tp-*/.site-list-* classes,
// already shared in style.css (loaded on every page), so it comes out
// themed identically with no new CSS needed. Free-typing the whole value
// (like "1437" or "14:37") sidesteps the segment-ambiguity problem
// entirely instead of trying to fix it.
let schedFieldPopupClose = null;
let schedFieldPopupAnchor = null;

function schedCloseFieldPopup() {
  if (schedFieldPopupClose) { schedFieldPopupClose(); schedFieldPopupClose = null; }
  schedFieldPopupAnchor = null;
}

// Toggle helper for a field's open button: closes the popup if it's already
// open for this exact anchor (so a second click closes instead of
// re-opening an identical popup), otherwise runs `openFn` to open it fresh.
function schedToggleFieldPopup(anchor, openFn) {
  if (schedFieldPopupAnchor === anchor) { schedCloseFieldPopup(); return; }
  openFn();
}

function schedPositionFieldPopup(pop, anchor) {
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
// close function.
function schedOpenFieldPopup(anchor, pop) {
  schedCloseFieldPopup();
  pop.style.position = 'fixed';
  document.body.appendChild(pop);
  schedPositionFieldPopup(pop, anchor);

  function onDocMousedown(e) {
    if (!pop.contains(e.target) && e.target !== anchor) close();
  }
  function onKeydown(e) {
    if (e.key === 'Escape') { e.stopPropagation(); close(); anchor.focus(); }
  }
  function onReposition() { schedPositionFieldPopup(pop, anchor); }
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
    if (schedFieldPopupClose === close) { schedFieldPopupClose = null; schedFieldPopupAnchor = null; }
  }
  schedFieldPopupClose = close;
  schedFieldPopupAnchor = anchor;
  return close;
}

function schedClockIcon() {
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

function schedTimeOptions() {
  const opts = [];
  for (let h = 0; h < 24; h++) {
    for (let m = 0; m < 60; m += 15) opts.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
  }
  return opts;
}

// Accepts what a user is likely to type — "14:30", "14.30", "930", "0930" —
// and normalizes to strict "HH:MM", or null if unparseable.
function schedParseTimeInput(raw) {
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

function schedOpenTimePicker(anchor, currentValue, onSelect) {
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

  // Scroll to the option nearest currentValue so the popup opens showing
  // roughly where you are — the list only offers 15-min-grid options, and
  // currentValue can easily fall off that grid (e.g. a slot's end time
  // derived from a non-15-min segment/gap), so this is a nearest match, not
  // necessarily exact. An exact match also gets the shared "selected" style
  // (site-utils.js's siteOpenTimePicker equivalent), even though clicking
  // any row closes the popup immediately — it's a quick visual anchor on open.
  const currentMinutes = currentValue ? timeToMinutes(currentValue) : null;
  let nearestRow = null;
  let nearestDiff = Infinity;
  for (const t of schedTimeOptions()) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'site-list-row';
    row.textContent = t;
    if (t === currentValue) row.classList.add('site-list-selected');
    if (currentMinutes !== null) {
      const diff = Math.abs(timeToMinutes(t) - currentMinutes);
      if (diff < nearestDiff) { nearestDiff = diff; nearestRow = row; }
    }
    row.addEventListener('click', () => { close(); onSelect(t); });
    list.appendChild(row);
  }

  const close = schedOpenFieldPopup(anchor, pop);
  if (nearestRow) nearestRow.scrollIntoView({ block: 'center' });
}

// Generic dropdown popup: `options` is [{value, label}]. Mirrors
// site-utils.js's siteOpenDropdownPicker (duplicated here for the same
// schedule.html-doesn't-load-site-utils.js reason as schedOpenTimePicker
// above), reusing the same .site-field-pop/.site-dd-pop/.site-list-row
// classes so it renders identically.
function schedOpenDropdownPicker(anchor, options, currentValue, onSelect) {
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

  const close = schedOpenFieldPopup(anchor, pop);
}

function schedCreateDropdownField(options, initialValue) {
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
    text.textContent = opt ? opt.label : 'Vælg';
    text.classList.toggle('site-field-placeholder', !opt);
  }
  Object.defineProperty(btn, 'value', {
    get() { return _value; },
    set(v) { _value = v; render(); },
  });
  render();

  btn.addEventListener('click', () => {
    schedToggleFieldPopup(btn, () => {
      schedOpenDropdownPicker(btn, options, _value, (v) => {
        _value = v;
        render();
        btn.dispatchEvent(new Event('change'));
      });
    });
  });
  return btn;
}

function schedCreateTimeField(initialValue) {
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
  toggle.appendChild(schedClockIcon());
  toggle.setAttribute('aria-label', 'Vælg tidspunkt');

  wrap.appendChild(input);
  wrap.appendChild(toggle);

  let _value = initialValue || '';
  input.value = _value;

  Object.defineProperty(wrap, 'value', {
    get() { return _value; },
    set(v) { _value = v || ''; input.value = _value; },
  });

  function commit(newValue) {
    _value = newValue;
    input.value = _value;
  }

  input.addEventListener('blur', () => {
    const parsed = schedParseTimeInput(input.value);
    if (parsed === null) { input.value = _value; return; } // revert, keep last valid value
    commit(parsed);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
  });

  toggle.addEventListener('click', () => {
    schedToggleFieldPopup(toggle, () => {
      schedOpenTimePicker(toggle, _value, (t) => commit(t));
    });
  });

  return wrap;
}

function mountTimeField(mountId, fieldId, initialValue) {
  const mount = document.getElementById(mountId);
  const field = schedCreateTimeField(initialValue);
  field.id = fieldId;
  mount.replaceWith(field);
  return field;
}

function mountDropdownField(mountId, fieldId, options, initialValue) {
  const mount = document.getElementById(mountId);
  const field = schedCreateDropdownField(options, initialValue);
  field.id = fieldId;
  mount.replaceWith(field);
  return field;
}

function minuteOptions(values) {
  return values.map((v) => ({ value: String(v), label: `${v} min` }));
}

// ── Boot ──────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  mountTimeField('input-start-mount', 'input-start', '10:00');
  mountTimeField('input-end-mount', 'input-end', '17:00');
  mountTimeField('absent-form-start-mount', 'absent-form-start', '');
  mountTimeField('absent-form-end-mount', 'absent-form-end', '');
  mountDropdownField('input-segment-mount', 'input-segment', minuteOptions([5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]), '25');
  mountDropdownField('input-gap-mount', 'input-gap', minuteOptions([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), '5');

  // Load scenes/cast up front — a plain page reload is NOT on its own a safe
  // moment to prefer a fresh manus override: state.allScenes always starts
  // empty here regardless of whether restoreState() (below) is about to
  // restore a grid full of placements from localStorage. hasSavedPlacements()
  // peeks that same localStorage snapshot first so the override is only
  // used when this really is a from-scratch session (see loadScenes() below).
  await loadScenes(!hasSavedPlacements());

  document.getElementById('btn-build').addEventListener('click', buildGrid);
  document.getElementById('btn-lokalebooking').addEventListener('click', openLokalebookingModal);
  const fravaerBtn = document.getElementById('btn-fravaer');
  fravaerBtn.hidden = !siteHasLevel('boss');
  fravaerBtn.addEventListener('click', openFravaerModal);
  document.getElementById('btn-export').addEventListener('click', () => window.print());
  document.addEventListener('keydown', schedHandleUndoKey);
  document.getElementById('btn-clear-schedule').addEventListener('click', clearSchedule);
  document.getElementById('clear-confirm-cancel').addEventListener('click', closeClearConfirm);
  document.getElementById('clear-confirm-ok').addEventListener('click', confirmClearSchedule);
  document.getElementById('clear-confirm-overlay').addEventListener('click', e => {
    if (e.target === e.currentTarget) closeClearConfirm();
  });
  document.getElementById('build-confirm-cancel').addEventListener('click', closeBuildConfirm);
  document.getElementById('build-confirm-ok').addEventListener('click', confirmBuildGrid);
  document.getElementById('build-confirm-overlay').addEventListener('click', e => {
    if (e.target === e.currentTarget) closeBuildConfirm();
  });
  document.getElementById('picker-close').addEventListener('click', closePicker);
  document.getElementById('picker-overlay').addEventListener('click', e => {
    if (e.target === e.currentTarget) closePicker();
  });
  document.getElementById('picker-confirm').addEventListener('click', confirmPicker);
  document.getElementById('btn-add-absent').addEventListener('click', openAbsentForm);
  document.getElementById('absent-form-cancel').addEventListener('click', closeAbsentForm);
  document.getElementById('absent-form-confirm').addEventListener('click', addAbsence);

  const titleEl = document.getElementById('sched-grid-title');
  titleEl.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); titleEl.blur(); }
  });
  titleEl.addEventListener('blur', () => {
    const val = titleEl.textContent.trim() || 'MatRevy Øveplan';
    titleEl.textContent = val;
    state.title = val;
    saveState();
  });

  // Restore from localStorage if available
  restoreState();
});

// ── Time helpers ──────────────────────────────────────────
function timeToMinutes(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}
function minutesToTime(m) {
  const h = Math.floor(m / 60);
  const min = m % 60;
  return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
}
function buildSlots(startTime, endTime, segmentMinutes, gapMinutes = 0) {
  const start = timeToMinutes(startTime);
  const end   = timeToMinutes(endTime);
  const slots = [];
  // The gap is dead space between slots, not part of any slot's own
  // duration, so a slot's own endMinutes stays start+segmentMinutes
  // regardless of gap — only the step to the next slot's start grows.
  for (let t = start; t + segmentMinutes - 5 <= end; t += segmentMinutes + gapMinutes) {
    slots.push({
      label: minutesToTime(t) + '-' + minutesToTime(t + segmentMinutes),
      startMinutes: t,
      endMinutes: t + segmentMinutes,
    });
  }
  return slots;
}

// ── Manus-save freshness ────────────────────────────────────
// schedule.html doesn't load site-utils.js (it must keep working over
// file://, per the top-of-file note above), so this is a small, read-only
// copy of just the override-reading half of site-utils.js's
// siteSaveOverride/siteLoadOverride: manus.js's Gem (manusSaveMain, via
// manus-data.js's setManusSavedOverride) persists its saved scenes/cast to
// this same localStorage key so a freshly-loaded Øveplan session — nothing
// built on the grid yet — can start from it instead of waiting the few seconds
// it takes the worker to regenerate scenes-data.js. Never consulted once a
// grid already exists (see loadScenes()/clearSchedule() below) — swapping
// scene/cast data out from under an in-progress schedule could silently
// invalidate placements (e.g. a dance-split boundary shifting a cast member
// into/out of the "(Dans)" half, orphaning a placed cell's sceneId).
const MANUS_OVERRIDE_TTL_MS = 5 * 60 * 1000; // matches site-utils.js's SITE_OVERRIDE_TTL_MS
function loadManusOverride() {
  try {
    const raw = localStorage.getItem('matrevy-override-manus');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.savedAt !== 'number' || Date.now() - parsed.savedAt > MANUS_OVERRIDE_TTL_MS) {
      return null;
    }
    return parsed.data;
  } catch (e) {
    return null;
  }
}

// Peeks the persisted schedule snapshot (the same localStorage key
// saveState()/restoreState() use) purely to check whether it holds any
// actual placements — without fully restoring it. Used only to gate the
// boot-time loadScenes() call below: a page reload always starts with an
// empty in-memory state.grid, so state.grid.length alone can't tell "fresh
// session" apart from "about to restore a grid full of placements."
function hasSavedPlacements() {
  try {
    const raw = localStorage.getItem('matrevy-schedule');
    if (!raw) return false;
    const snap = JSON.parse(raw);
    return Array.isArray(snap.grid) && snap.grid.some(row => Array.isArray(row) && row.some(cell => cell != null));
  } catch (e) {
    return false;
  }
}

// Revyster only get the scenes once Manus's "Revyster kan se manus" and
// "Revyster kan se roller" toggles (config.pdfLinksVisibleToRevyst,
// config.rolesVisibleToRevyst) are both on; boss/admin always do. Cosmetic
// like every read gate on this site. Reads the same config shadow Manus
// writes, so flipping the toggle shows here in that browser right away.
// The cast roster stays (Rekvisitten, Fravær, "Andre revyster").
let schedManusHidden = false;
function schedManusVisible() {
  if (siteHasLevel('boss')) return true;
  const config = schedLoadOverride('config') || (typeof CONFIG_DATA !== 'undefined' ? CONFIG_DATA : {});
  return !!config.pdfLinksVisibleToRevyst && !!config.rolesVisibleToRevyst;
}

function schedManusHiddenNote() {
  const config = schedLoadOverride('config') || (typeof CONFIG_DATA !== 'undefined' ? CONFIG_DATA : {});
  const note = document.createElement('div');
  note.className = 'scene-hidden-note';
  note.textContent = config.pdfLinksVisibleToRevyst ? 'Rollerne er ikke frigivet endnu.' : 'Manus er ikke frigivet endnu.';
  return note;
}

// ── Load scenes ───────────────────────────────────────────
// Data is embedded via scenes-data.js (SCENES_DATA constant) to avoid
// fetch() failing on file:// protocol when opened locally.
// allowOverride defaults to false (never touch the manus override) so any
// future bare call fails safe; each call site below opts in explicitly only
// when it can actually guarantee nothing is placed yet.
async function loadScenes(allowOverride = false) {
  if (state.allScenes.length) return;
  schedManusHidden = !schedManusVisible();
  // CUSTOM_SCENES first so they sort above "Akt 1" in the act-grouped lists.
  // Prefer a still-fresh manus.js save over the embedded SCENES_DATA/CAST_DATA
  // — see loadManusOverride() above for why this is only safe to do here
  // (nothing on the grid yet) and not once a session is already in progress.
  const override = allowOverride ? loadManusOverride() : null;
  const scenesData = schedManusHidden ? [] : (override ? override.scenes : SCENES_DATA);
  const castData   = override ? override.cast   : CAST_DATA;
  const sangboss = castData.find(c => c && c.sangboss === true);
  schedSangbossName = sangboss ? sangboss.name : null;
  state.allScenes = applyScenePartSplits([...CUSTOM_SCENES, ...scenesData]);
  // Placeholders ("Skuespiller", "Danser 2", …) aren't people: left out of
  // the roster (Andre revyster, Opmærksomhed, Rekvisitten, Fravær) and
  // never counted as a clash (schedIsPlaceholderName). A scene's own cast
  // line still shows them.
  schedPlaceholderNames = new Set(castData.filter(castIsPlaceholder).map(c => c.name));
  state.allCast = castData.filter(c => !castIsPlaceholder(c));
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

let schedPlaceholderNames = new Set();
function schedIsPlaceholderName(name) {
  return schedPlaceholderNames.has(name) || CAST_PLACEHOLDER_RE.test(String(name || '').trim());
}

// ── Build grid ────────────────────────────────────────────
async function buildGrid() {
  await loadScenes();

  const startTime = document.getElementById('input-start').value || '10:00';
  const endTime   = document.getElementById('input-end').value   || '17:00';
  const segmentMinutes = parseInt(document.getElementById('input-segment').value, 10) || 30;
  const gapMinutes = parseInt(document.getElementById('input-gap').value, 10) || 0;

  const roomLines = document.getElementById('input-rooms').value
    .split('\n').map(r => r.trim()).filter(Boolean);

  if (!roomLines.length) { alert('Tilføj mindst ét lokale.'); return; }
  if (timeToMinutes(startTime) >= timeToMinutes(endTime)) {
    alert('Sluttidspunktet skal være efter starttidspunktet.'); return;
  }

  // Preserve existing grid assignments (and any manually-edited slot times,
  // see openSlotTimeEditor) if the time CONFIG matches the last build —
  // rooms are handled below by NAME, not index, so adding/removing/
  // reordering rooms doesn't wipe or misattribute existing placements.
  // Comparing config fields (not the freshly-regenerated slots array itself)
  // means state.slots is left completely untouched when nothing time-related
  // changed, so a manual per-slot time edit survives a rebuild that only
  // changes e.g. the room list.
  const configChanged = !state.slotsConfig ||
    state.slotsConfig.startTime !== startTime ||
    state.slotsConfig.endTime !== endTime ||
    state.slotsConfig.segmentMinutes !== segmentMinutes ||
    state.slotsConfig.gapMinutes !== gapMinutes;
  const build = { startTime, endTime, segmentMinutes, gapMinutes, roomLines, configChanged };

  // Placements the rebuild would drop: every one when the time config
  // changed, otherwise only those in rooms no longer in the list. Asked
  // first (Ctrl+Z can bring them back, but only until a reload).
  const lost = countPlacementsLostByBuild(build);
  if (lost > 0) {
    pendingBuild = build;
    document.getElementById('build-confirm-body').textContent = configChanged
      ? `Tidspunkterne er ændret, så skemaet ryddes (${lost} ${lost === 1 ? 'placering' : 'placeringer'}). Du kan fortryde med Ctrl+Z.`
      : `${lost} ${lost === 1 ? 'placering' : 'placeringer'} i fjernede lokaler forsvinder. Du kan fortryde med Ctrl+Z.`;
    document.getElementById('build-confirm-overlay').style.display = 'flex';
    return;
  }
  applyBuild(build);
}

let pendingBuild = null;

function countPlacementsLostByBuild({ roomLines, configChanged }) {
  let lost = 0;
  state.grid.forEach(row => {
    (row || []).forEach((cell, ri) => {
      if (cell != null && !schedIsSpanCont(cell) && (configChanged || !roomLines.includes(state.rooms[ri]))) lost++;
    });
  });
  return lost;
}

function closeBuildConfirm() {
  pendingBuild = null;
  document.getElementById('build-confirm-overlay').style.display = 'none';
}

function confirmBuildGrid() {
  const build = pendingBuild;
  closeBuildConfirm();
  if (build) applyBuild(build);
}

function applyBuild({ startTime, endTime, segmentMinutes, gapMinutes, roomLines, configChanged }) {
  const oldRooms = state.rooms;
  const oldGrid  = state.grid;

  state.rooms = roomLines;
  if (configChanged) state.slots = buildSlots(startTime, endTime, segmentMinutes, gapMinutes);
  state.slotsConfig = { startTime, endTime, segmentMinutes, gapMinutes };

  // Build scenes list — priority always comes fresh from data/scenes.json
  // (via state.allScenes), never carried over locally: Øveplan is a
  // read-only consumer of Manus's Stjerneark priority, not a second place to
  // edit it.
  state.scenes = state.allScenes
    .filter(s => s.schedulable)
    .map(s => ({ ...s }));

  // Reset grid only if the time configuration changed — slot indices no
  // longer correspond to the same time windows, so nothing can be carried
  // over safely in that case.
  if (configChanged) {
    state.grid = state.slots.map(() => state.rooms.map(() => null));
  } else {
    // Preserve each room's placements by matching its NAME against the old
    // room list (not its array position) — a room appended, removed, or
    // reordered keeps its own placements attached to it; a renamed room is
    // treated as a new room (its old placements can't be told apart from a
    // genuine remove+add from a flat text-list diff).
    state.grid = state.slots.map((_, si) =>
      state.rooms.map(room => {
        const oldRi = oldRooms.indexOf(room);
        return (oldRi !== -1 && oldGrid[si] && oldGrid[si][oldRi] !== undefined)
          ? oldGrid[si][oldRi] : null;
      })
    );
  }

  const titleEl = document.getElementById('sched-grid-title');
  if (!titleEl.textContent.trim()) titleEl.textContent = state.title || 'MatRevy Øveplan';
  document.getElementById('sched-empty-state').style.display = 'none';
  document.getElementById('sched-grid-container').style.display = 'block';
  document.getElementById('scene-sidebar').style.display = 'block';

  renderGrid();
  renderSceneSidebar();
  saveState();

  // On a phone the plan is far below the button, so go to it.
  if (window.matchMedia('(max-width: 719px)').matches) {
    document.querySelector('.sched-main').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

// ── Render grid ───────────────────────────────────────────
function renderGrid() {
  schedNormalizeSpans();
  const thead = document.getElementById('sched-thead');
  const tbody = document.getElementById('sched-tbody');

  // Header row
  let hRow = '<tr><th class="col-time">Tidspunkt</th>';
  for (const room of state.rooms) hRow += `<th>${escHtml(room)}</th>`;
  hRow += '</tr>';
  thead.innerHTML = hRow;

  // Body rows
  tbody.innerHTML = '';
  state.slots.forEach((slot, si) => {
    const tr = document.createElement('tr');
    // Time cell — clicking it opens the slot's own time editor. Scenes are
    // still addable per-room via each empty cell's own "+" (see renderCell),
    // so this doesn't remove any existing way to place a scene.
    const timeTd = document.createElement('td');
    timeTd.className = 'col-time col-time-clickable';
    timeTd.dataset.slot = si;
    timeTd.textContent = slot.label;
    timeTd.title = 'Klik for at redigere tidspunktet, træk op eller ned for at se hvem der er fri';
    timeTd.onclick = () => openSlotTimeEditor(si);
    timeTd.onmousedown = e => schedStartRangeDrag(e, si);
    tr.appendChild(timeTd);

    // Room cells. A row covered by a placement from above (a span marker)
    // gets no cell of its own: the head cell's rowSpan reaches down into it.
    state.rooms.forEach((_, ri) => {
      if (schedIsSpanCont(state.grid[si][ri])) return;
      const td = document.createElement('td');
      td.dataset.slot = si;
      td.dataset.room = ri;
      const span = state.grid[si][ri] ? schedSpanRows(si, ri).length : 1;
      if (span > 1) td.rowSpan = span;
      renderCell(td, si, ri);
      tr.appendChild(td);
    });

    tbody.appendChild(tr);
  });

  renderAttentionSection();
}

// ── Merge/split adjacent timeslots ────────────────────────
// Both actions live inside the per-slot time editor modal (see the "Flet
// (op)"/"Split"/"Flet (ned)" row in renderSlotTimeEditor below) rather than
// anywhere on the grid itself.
//
// Merging two slots is only allowed when no room holds a placement in both
// (the merged row would otherwise have nowhere to put two different
// placements in one cell) — the modal disables the relevant button with an
// explanatory title when blocked, rather than hiding it.
function canMergeSlots(si) {
  if (si < 0 || si + 1 >= state.grid.length) return false;
  // A stretched placement continuing from row si into si+1 is fine: the
  // merged row simply keeps it.
  return state.rooms.every((_, ri) => !(state.grid[si][ri] && state.grid[si + 1][ri]
    && !schedIsSpanCont(state.grid[si + 1][ri])));
}

// Combines slot si and si+1 into one slot spanning the earliest start and
// latest end of the two (per-room placements carry straight over — at most
// one of the two slots has one, per canMergeSlots' gate above).
function mergeSlots(si) {
  if (!canMergeSlots(si)) return;
  const rangeA = getSlotRange(si);
  const rangeB = getSlotRange(si + 1);
  const start = Math.min(rangeA.start, rangeB.start);
  const end = Math.max(rangeA.end, rangeB.end);
  const mergedRow = state.rooms.map((_, ri) => {
    const lower = state.grid[si + 1][ri];
    return state.grid[si][ri] || (schedIsSpanCont(lower) ? null : lower);
  });

  state.slots.splice(si, 2, {
    startMinutes: start,
    endMinutes: end,
    label: minutesToTime(start) + '-' + minutesToTime(end),
  });
  state.grid.splice(si, 2, mergedRow);

  renderGrid();
  renderSceneSidebar();
  saveState();
}

// Splits slot si into two independently-editable adjacent slots — startA/
// endA/startB/endB come straight from the modal's own two rows of time
// fields (see renderSlotTimeEditor's split mode below), so nothing here
// assumes they're contiguous or evenly divided. Any existing placement
// stays on the first (earlier) half; the second half starts empty — same
// "don't leave it silently dropped, but don't guess which half either"
// posture as mergeSlots' room-carrying.
function splitSlot(si, startA, endA, startB, endB) {
  const firstRow = state.grid[si];
  // A placement stretched across the split row and the row below keeps
  // covering the new second half too, so the stretch stays in one piece.
  const nextRow = state.grid[si + 1] || [];
  const secondRow = state.rooms.map((_, ri) =>
    firstRow[ri] && schedIsSpanCont(nextRow[ri]) ? { spanCont: true } : null);

  state.slots.splice(si, 1,
    { startMinutes: startA, endMinutes: endA, label: minutesToTime(startA) + '-' + minutesToTime(endA) },
    { startMinutes: startB, endMinutes: endB, label: minutesToTime(startB) + '-' + minutesToTime(endB) },
  );
  state.grid.splice(si, 1, firstRow, secondRow);

  renderGrid();
  renderSceneSidebar();
  saveState();
}

function buildMergeButton(si) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'sched-merge-btn';
  btn.appendChild(schedMergeIcon());
  if (canMergeSlots(si)) {
    btn.title = 'Sammenlæg med næste tidsrum';
    // Sits inside the time cell, which has its own onclick (opens the slot
    // time editor) — stop the click from bubbling there too.
    btn.onclick = e => { e.stopPropagation(); mergeSlots(si); };
  } else {
    btn.disabled = true;
    btn.title = 'Kan ikke sammenlægges, da mindst ét lokale har en scene i begge tidsrum';
  }
  return btn;
}

function renderCell(td, si, ri) {
  const assignment = state.grid[si][ri];
  td.innerHTML = '';
  td.ondragover  = null;
  td.ondrop      = null;
  td.ondragleave = null;

  const inner = document.createElement('div');
  inner.className = 'cell-inner';

  if (!assignment) {
    inner.classList.add('cell-empty');
    inner.innerHTML = '<div class="cell-plus">+</div>';
    inner.onclick = () => openPicker(si, ri);
    inner.onmousedown = e => schedStartRangeDrag(e, si);
    inner.oncontextmenu = e => { e.preventDefault(); schedOpenCellMenu(e, si, ri); };
    inner.ondragover = e => { e.preventDefault(); highlightDrop(td, si, ri); };
    inner.ondragleave = () => clearDropHighlight(td);
    inner.ondrop = e => { e.preventDefault(); handleDrop(si, ri); };
  } else {
    const scene = getSceneById(assignment.sceneId);
    const rows = schedSpanRows(si, ri);
    const conflicts = [...new Set(rows.flatMap(s => getConflicts(s, ri, assignment)))];
    inner.classList.add('cell-filled');
    if (conflicts.length) inner.classList.add('has-conflict');
    inner.draggable = true;
    inner.oncontextmenu = e => { e.preventDefault(); schedOpenCellMenu(e, si, ri); };
    inner.ondragstart = () => startDrag(assignment.sceneId, si, ri, {
      span: rows.length,
      customCast: assignment.customCast || null,
      crossedOutCast: assignment.crossedOutCast || null,
      pairedSceneIds: schedCellSceneIds(assignment).slice(1),
      customText: assignment.customText || null,
      customName: assignment.customName || null,
    });
    inner.ondragover  = e => { e.preventDefault(); highlightDrop(td, si, ri); };
    inner.ondragleave = () => clearDropHighlight(td);
    inner.ondrop      = e => { e.preventDefault(); handleDrop(si, ri); };
    inner.title = scene && scene.id === SCENEMODE_ID
      ? 'Klik for at redigere tekst, træk for at flytte'
      : 'Klik for at redigere rollebesætning, træk for at flytte';
    if (scene && scene.id === SCENEMODE_ID) {
      inner.onclick = () => openScenemodeTextEditor(si, ri);
    } else if (scene) {
      inner.onclick = () => openCellEditor(si, ri);
    }

    // Scene name
    const nameEl = document.createElement('div');
    nameEl.className = 'cell-scene-name';
    nameEl.textContent = schedCellName(assignment);
    inner.appendChild(nameEl);

    // Cast list
    if (scene && scene.id === SCENEMODE_ID) {
      const castEl = document.createElement('div');
      castEl.className = 'cell-cast-list';
      castEl.textContent = assignment.customText || 'Alle';
      inner.appendChild(castEl);
    } else if (scene) {
      const names = getDisplayCastNames(assignment);
      if (names.length) {
        const castEl = document.createElement('div');
        castEl.className = 'cell-cast-list';
        castEl.innerHTML = renderCastListHtml(names, rows, assignment);
        inner.appendChild(castEl);
      }
    }

    // Conflict badge
    if (conflicts.length) {
      const badge = document.createElement('div');
      badge.className = 'conflict-badge';
      badge.textContent = '⚠ ' + conflicts.join(', ');
      inner.appendChild(badge);
    }

    // Remove button
    const removeBtn = document.createElement('button');
    removeBtn.className = 'cell-remove';
    removeBtn.textContent = '✕';
    removeBtn.title = 'Fjern scene';
    removeBtn.onclick = e => { e.stopPropagation(); removeFromCell(si, ri); };
    inner.appendChild(removeBtn);
  }

  td.appendChild(inner);
}

// ── Stretched placements (Dobbeltsegment) ─────────────────
// A placement can cover several rows in its room (the right-click menu's
// "Dobbeltsegment"): each row below the head cell holds a `{ spanCont: true }`
// marker, "the placement above continues here". No indexes or copies are
// stored, so editing the head edits the whole stretch and inserting or
// removing rows can't leave a marker pointing at the wrong row. A marker is
// non-null, so every "is this cell empty?" check already treats a covered
// cell as taken; anything that needs the placement itself (cast, conflicts,
// counts) reads through schedCellAt().
function schedIsSpanCont(c) {
  return !!(c && c.spanCont);
}

// Row of the head cell for the placement covering (si, ri).
function schedSpanHead(si, ri) {
  let s = si;
  while (s > 0 && schedIsSpanCont(state.grid[s][ri])) s--;
  return s;
}

// The placement covering (si, ri), resolving span markers, or null.
function schedCellAt(si, ri) {
  const row = state.grid[si];
  const c = row ? row[ri] : null;
  if (!c) return null;
  if (!schedIsSpanCont(c)) return c;
  const head = state.grid[schedSpanHead(si, ri)][ri];
  return head && !schedIsSpanCont(head) ? head : null;
}

// Rows covered by the placement whose head cell is (si, ri).
function schedSpanRows(si, ri) {
  const rows = [si];
  for (let s = si + 1; s < state.grid.length && schedIsSpanCont(state.grid[s][ri]); s++) rows.push(s);
  return rows;
}

// Drops markers left with nothing above them (row 0, or below an empty
// cell). Runs at the top of renderGrid(), so every structural change
// (merge/split/build/drop/undo/restore) heals itself.
function schedNormalizeSpans() {
  state.grid.forEach((row, si) => {
    row.forEach((c, ri) => {
      if (schedIsSpanCont(c) && !(si > 0 && state.grid[si - 1][ri])) row[ri] = null;
    });
  });
}

// Puts `placement` at (si, ri) and stretches it `len` rows down, as far as
// the cells below are empty.
function schedPlaceWithSpan(si, ri, placement, len) {
  state.grid[si][ri] = placement;
  for (let k = 1; k < len; k++) {
    const s = si + k;
    if (s >= state.grid.length || state.grid[s][ri]) break;
    state.grid[s][ri] = { spanCont: true };
  }
}

// Clears the placement headed at (si, ri) and every row it covers.
function schedClearSpan(si, ri) {
  for (const s of schedSpanRows(si, ri)) state.grid[s][ri] = null;
}

// Why the placement headed at (si, ri) can't take one more row, or ''.
function schedExtendBlockedReason(si, ri) {
  const rows = schedSpanRows(si, ri);
  const next = rows[rows.length - 1] + 1;
  if (next >= state.grid.length) return 'Der er ingen række nedenunder';
  if (state.grid[next][ri]) return 'Lokalet er optaget i rækken nedenunder';
  return '';
}

function schedExtendSpan(si, ri) {
  if (schedExtendBlockedReason(si, ri)) return;
  const rows = schedSpanRows(si, ri);
  state.grid[rows[rows.length - 1] + 1][ri] = { spanCont: true };
  renderGrid();
  renderSceneSidebar();
  saveState();
}

function schedShrinkSpan(si, ri) {
  const rows = schedSpanRows(si, ri);
  if (rows.length < 2) return;
  state.grid[rows[rows.length - 1]][ri] = null;
  renderGrid();
  renderSceneSidebar();
  saveState();
}

// ── Conflict detection ────────────────────────────────────
// Cast names actually shown by default for a scene part (its
// `defaultNames`, see splitSceneParts) — never Statist/Ninja, and narrowed
// to the roles relevant to that part. This is the set that's genuinely "written down" on
// the schedule for a placement that hasn't been hand-edited, so it's the
// basis for both display (getCellCastNames/getDisplayCastNames below) and
// overlap detection (getConflicts/getPickerConflictNames) alike — a Statist
// nobody actually cast for a given day shouldn't trigger a false overlap
// just for existing in the scene's full data/scenes.json cast list.
function filteredCastNames(scene) {
  if (!scene || scene.custom) return [];
  if (scene.defaultNames) return scene.defaultNames;
  return schedMainDefaultNames(scene, scene.cast || []);
}

// Rekvisitten's cast is picked per-placement (cell.customCast), not fixed on
// the scene definition, so conflict checks resolve cast names per-cell.
// Once cell.customCast exists (a merged placement, or anything the
// coordinator has explicitly picked via the cell editor — including a
// Statist/Ninja/etc. added on purpose) it's returned verbatim, never
// re-filtered, so an explicit choice always sticks and IS then checked for
// overlap — only the *unfiltered* default falls back to filteredCastNames().
function getCellCastNames(cell) {
  if (!cell) return [];
  if (cell.customCast) return cell.customCast;
  return filteredCastNames(getSceneById(cell.sceneId));
}

// Historically a separate function; getCellCastNames() now *is* the display
// cast (see filteredCastNames() above), so this is a thin alias kept for
// call sites that are conceptually about "what's shown on the cell" rather
// than "what to check for conflicts."
function getDisplayCastNames(cell) {
  return getCellCastNames(cell);
}

// Builds cast-list HTML as one <span> per name with the separator embedded
// inside the span (never a bare text node between spans), so a
// display:block rule on the span (e.g. in print) can't strand a lone comma
// on its own line between names.
function renderCastListHtml(names, rows, cell) {
  return names.map((n, i) => {
    const crossedOut = isPersonCrossedOutAtCell(n, cell);
    const absent = !crossedOut && rows.some(s => isPersonAbsentAtSlot(n, s));
    const sep = i < names.length - 1 ? ', ' : '';
    // The separator sits outside the "absent"/"crossed-out" span so the
    // strikethrough only crosses the name itself, not the trailing comma.
    const cls = crossedOut ? 'crossed-out' : absent ? 'absent' : null;
    const nameHtml = cls ? `<span class="${cls}">${escHtml(n)}</span>` : escHtml(n);
    return `<span>${nameHtml}${sep}</span>`;
  }).join('');
}

function getConflicts(si, ri, cell) {
  const castNames = getCellCastNames(cell).filter(n => !isPersonCrossedOutAtCell(n, cell) && !schedIsPlaceholderName(n));
  if (!castNames.length) return [];
  const conflicts = [];
  state.rooms.forEach((_, otherRi) => {
    if (otherRi === ri) return;
    const other = schedCellAt(si, otherRi);
    if (!other) return;
    const otherCast = getCellCastNames(other).filter(n => !isPersonCrossedOutAtCell(n, other));
    const clash = castNames.filter(n => otherCast.includes(n) && !isPersonAbsentAtSlot(n, si));
    if (clash.length) conflicts.push(...clash);
  });
  return [...new Set(conflicts)];
}

function castConflictsAtNames(si, castNames, excludeRi = -1) {
  // Returns true if placing a scene with these cast names at slot si would create a conflict.
  // The caller is expected to already have excluded any of its own crossed-out
  // names from castNames (see highlightDrop) — this function only knows the
  // "other" side's cells, so it exempts crossed-out members there itself.
  if (!castNames.length) return false;
  const names = new Set(castNames.filter(n => !isPersonAbsentAtSlot(n, si) && !schedIsPlaceholderName(n)));
  for (let ri = 0; ri < state.rooms.length; ri++) {
    if (ri === excludeRi) continue;
    const other = schedCellAt(si, ri);
    if (!other) continue;
    for (const n of getCellCastNames(other)) {
      if (isPersonCrossedOutAtCell(n, other)) continue;
      if (names.has(n)) return true;
    }
  }
  return false;
}

function castConflictsAt(si, sceneId, excludeRi = -1) {
  const scene = getSceneById(sceneId);
  return scene ? castConflictsAtNames(si, scene.cast.map(c => c.name), excludeRi) : false;
}

// ── Drag & drop ───────────────────────────────────────────
let dragState = null; // { sceneId, fromSlot, fromRoom, customCast, crossedOutCast, pairedSceneIds }

function startDrag(sceneId, fromSlot, fromRoom, extra = {}) {
  dragState = { sceneId, fromSlot: fromSlot ?? null, fromRoom: fromRoom ?? null, ...extra };
  // Mark chip as dragging
  const chip = document.querySelector(`.scene-chip[data-id="${sceneId}"]`);
  if (chip) chip.classList.add('dragging');
}

function highlightDrop(td, si, ri) {
  clearAllDropHighlights();
  if (!dragState) return;
  const castNames = getCellCastNames(dragState).filter(n => !isPersonCrossedOutAtCell(n, dragState));
  // Check every row the drop would cover. The dragged placement's own
  // source cells don't count against it.
  const { fromSlot, fromRoom } = dragState;
  const span = dragState.span || 1;
  const fromCovers = s => fromSlot !== null && s >= fromSlot && s < fromSlot + span;
  let wouldConflict = false;
  for (let k = 0; k < span; k++) {
    const s = si + k;
    if (s >= state.grid.length) break;
    const ownCell = ri === fromRoom && fromCovers(s);
    if (k > 0 && state.grid[s][ri] && !ownCell) break;
    if (castConflictsAtNames(s, castNames, fromCovers(s) ? fromRoom : -1)) { wouldConflict = true; break; }
  }
  td.querySelector('.cell-inner').classList.add(wouldConflict ? 'cell-drop-blocked' : 'cell-drop-target');
}

function clearDropHighlight(td) {
  const inner = td.querySelector('.cell-inner');
  if (inner) { inner.classList.remove('cell-drop-target', 'cell-drop-blocked'); }
}

function clearAllDropHighlights() {
  document.querySelectorAll('.cell-drop-target, .cell-drop-blocked').forEach(el => {
    el.classList.remove('cell-drop-target', 'cell-drop-blocked');
  });
}

function handleDrop(toSlot, toRoom) {
  clearAllDropHighlights();
  if (!dragState) return;
  const { sceneId, fromSlot, fromRoom, customCast, crossedOutCast, pairedSceneIds, customText, customName } = dragState;
  const span = dragState.span || 1;
  dragState = null;

  // Remove chip dragging style
  document.querySelectorAll('.scene-chip.dragging').forEach(c => c.classList.remove('dragging'));

  // Don't drop onto itself
  if (fromSlot === toSlot && fromRoom === toRoom) return;

  const fromGrid = fromSlot !== null && fromRoom !== null;

  // Lift the target's placement (with its stretch) and the source's, then
  // put them down again: the dragged one at the target, the old target
  // one (on a swap) at the source. Each keeps its length as far as the
  // cells below are free. The target is never a span marker (those rows
  // render no cell to drop on).
  const existing = state.grid[toSlot][toRoom];
  const existingSpan = existing ? schedSpanRows(toSlot, toRoom).length : 0;
  if (existing) schedClearSpan(toSlot, toRoom);
  if (fromGrid) schedClearSpan(fromSlot, fromRoom);

  const placed = { sceneId };
  if (customCast) placed.customCast = customCast;
  if (crossedOutCast && crossedOutCast.length) placed.crossedOutCast = crossedOutCast;
  if (pairedSceneIds && pairedSceneIds.length) placed.pairedSceneIds = pairedSceneIds;
  if (customText) placed.customText = customText;
  if (customName) placed.customName = customName;
  if (existing && fromGrid) schedPlaceWithSpan(fromSlot, fromRoom, existing, existingSpan);
  schedPlaceWithSpan(toSlot, toRoom, placed, span);

  renderGrid();
  renderSceneSidebar();
  saveState();
}

// ── Remove from cell ──────────────────────────────────────
// Re-renders the whole grid, not just this cell: the other cells in the
// rows it covered may have been red only because of it.
function removeFromCell(si, ri) {
  schedClearSpan(si, ri);
  renderGrid();
  renderSceneSidebar();
  saveState();
}

function clearSchedule() {
  if (!state.grid.length) return;
  document.getElementById('clear-confirm-overlay').style.display = 'flex';
}

function closeClearConfirm() {
  document.getElementById('clear-confirm-overlay').style.display = 'none';
}

async function confirmClearSchedule() {
  closeClearConfirm();
  state.grid = state.slots.map(() => state.rooms.map(() => null));

  // Nothing is placed anymore, so this is as safe a moment as a fresh page
  // load to re-resolve scenes/cast — picking up a newer manus.js save (or
  // falling back to the real embedded data, if that override has since
  // expired) instead of staying pinned to whatever was loaded at the start
  // of this session. See loadManusOverride()/loadScenes() above for why this
  // can't happen while a grid is still in use.
  state.allScenes = [];
  state.allCast = [];
  await loadScenes(true); // safe: state.grid was just fully nulled above
  state.scenes = state.allScenes
    .filter(s => s.schedulable)
    .map(s => ({ ...s }));

  renderGrid();
  renderSceneSidebar();
  saveState();
}

// ── Right-click menu: Dobbeltsegment, Kopier, Indsæt ──────
// The copied placement lives in memory only (this tab, until reload).
let schedClipboard = null; // { placement, span }

// A zero-size stand-in anchor at the cursor, so the menu opens where the
// click was even on a tall stretched cell.
function schedPointAnchor(x, y) {
  return {
    getBoundingClientRect: () => ({ left: x, right: x, top: y, bottom: y, width: 0, height: 0 }),
    focus() {},
  };
}

function schedMenuItem(label, onClick, disabledReason) {
  const btn = schedEl('button', 'site-list-row sched-cell-menu-item', label);
  btn.type = 'button';
  if (disabledReason) {
    // aria-disabled rather than disabled, so the title still shows on hover.
    btn.setAttribute('aria-disabled', 'true');
    btn.classList.add('sched-cell-menu-disabled');
    btn.title = disabledReason;
  } else {
    btn.addEventListener('click', onClick);
  }
  return btn;
}

function schedOpenCellMenu(e, si, ri) {
  const pop = schedEl('div', 'site-field-pop sched-cell-menu');
  pop.setAttribute('role', 'menu');
  const run = fn => () => { close(); fn(); };
  const cell = state.grid[si][ri];

  if (cell) {
    const rows = schedSpanRows(si, ri);
    pop.appendChild(schedMenuItem('Dobbeltsegment', run(() => schedExtendSpan(si, ri)),
      schedExtendBlockedReason(si, ri)));
    if (rows.length > 1) {
      pop.appendChild(schedMenuItem('Fjern ekstra segment', run(() => schedShrinkSpan(si, ri))));
    }
    pop.appendChild(schedMenuItem('Kopier segment', run(() => {
      schedClipboard = { placement: JSON.parse(JSON.stringify(cell)), span: rows.length };
    })));
  } else {
    pop.appendChild(schedMenuItem('Indsæt segment', run(() => {
      schedPlaceWithSpan(si, ri, JSON.parse(JSON.stringify(schedClipboard.placement)), schedClipboard.span);
      renderGrid();
      renderSceneSidebar();
      saveState();
    }), schedClipboard ? '' : 'Kopier først et segment'));
  }

  const close = schedOpenFieldPopup(schedPointAnchor(e.clientX, e.clientY), pop);
}

// ── Who's free across several rows ────────────────────────
// Hold the mouse down on an empty cell or a time cell and drag into another
// row: on release a modal lists who has no segment anywhere in those rows.
// A placed scene's own drag still moves it (it's an HTML5 drag, which never
// reaches these mouse handlers).
let schedRangeDrag = null; // { start, current }

// Row index under the cursor's Y position (correct inside row-spanned
// cells, unlike the element under the cursor), clamped to the grid.
function schedRowAtY(y) {
  const trs = document.getElementById('sched-tbody').rows;
  if (!trs.length) return null;
  for (let i = 0; i < trs.length; i++) {
    const r = trs[i].getBoundingClientRect();
    if (y >= r.top && y < r.bottom) return i;
  }
  return y < trs[0].getBoundingClientRect().top ? 0 : trs.length - 1;
}

function schedPaintRange(lo, hi) {
  const on = lo !== null;
  document.body.classList.toggle('sched-range-selecting', on);
  Array.from(document.getElementById('sched-tbody').rows).forEach((tr, i) => {
    tr.classList.toggle('sched-row-range', on && i >= lo && i <= hi);
  });
}

function schedStartRangeDrag(e, si) {
  // Ctrl+click is a right-click on a Mac: leave it to the context menu.
  if (e.button !== 0 || e.ctrlKey) return;
  e.preventDefault(); // no text selection while dragging
  schedRangeDrag = { start: si, current: si };
  document.addEventListener('mousemove', schedRangeMove);
  document.addEventListener('mouseup', schedRangeEnd);
}

function schedRangeMove(e) {
  const d = schedRangeDrag;
  if (!d) return;
  const r = schedRowAtY(e.clientY);
  if (r === null || r === d.current) return;
  d.current = r;
  if (r === d.start) schedPaintRange(null, null);
  else schedPaintRange(Math.min(d.start, r), Math.max(d.start, r));
}

function schedRangeEnd() {
  document.removeEventListener('mousemove', schedRangeMove);
  document.removeEventListener('mouseup', schedRangeEnd);
  const d = schedRangeDrag;
  schedRangeDrag = null;
  schedPaintRange(null, null);
  if (!d || d.current === d.start) return; // same row: a plain click
  // Swallow the click this release is about to fire, so neither the picker
  // nor the time editor opens behind the modal.
  const swallow = ev => { ev.stopPropagation(); ev.preventDefault(); };
  document.addEventListener('click', swallow, { capture: true, once: true });
  setTimeout(() => document.removeEventListener('click', swallow, true), 0);
  openFreeCastModal(Math.min(d.start, d.current), Math.max(d.start, d.current));
}

// Absence windows for `name` clipped to [start, end), as "14:00-15:00", or
// null when they cover the whole range (or there are none: []).
function schedAbsenceWithin(name, start, end) {
  const parts = [];
  for (const a of state.absentees) {
    if (a.name !== name || a.start >= end || a.end <= start) continue;
    const from = Math.max(a.start, start);
    const to = Math.min(a.end, end);
    if (from <= start && to >= end) return null;
    parts.push(minutesToTime(from) + '-' + minutesToTime(to));
  }
  return parts;
}

function openFreeCastModal(lo, hi) {
  const start = getSlotRange(lo).start;
  const end = getSlotRange(hi).end;
  const rangeLabel = minutesToTime(start) + '-' + minutesToTime(end);

  // Everyone on a placement in these rows, with each placement listed once
  // (a stretched one with its full time span).
  const busy = new Map(); // name -> [label, ...]
  const seen = new Set();
  for (let s = lo; s <= hi; s++) {
    state.rooms.forEach((_, ri) => {
      const cell = schedCellAt(s, ri);
      if (!cell) return;
      const headSi = schedSpanHead(s, ri);
      const key = headSi + ':' + ri;
      if (seen.has(key)) return;
      seen.add(key);
      const rows = schedSpanRows(headSi, ri);
      const label = minutesToTime(getSlotRange(rows[0]).start) + '-'
        + minutesToTime(getSlotRange(rows[rows.length - 1]).end) + ' ' + schedCellName(cell);
      for (const n of getCellCastNames(cell)) {
        if (isPersonCrossedOutAtCell(n, cell) || schedIsPlaceholderName(n)) continue;
        if (!busy.has(n)) busy.set(n, []);
        busy.get(n).push(label);
      }
    });
  }
  const byName = (a, b) => a.localeCompare(b, 'da');
  const free = state.allCast.map(c => c.name).filter(n => !busy.has(n)).sort(byName);
  const busyNames = [...busy.keys()].sort(byName);

  const overlay = schedEl('div', 'login-overlay');
  const modal = schedEl('div', 'login-modal site-modal sched-free-modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', 'Revyster ' + rangeLabel);

  function close() {
    document.removeEventListener('keydown', onKeydown);
    overlay.remove();
  }
  function onKeydown(e) {
    if (e.key === 'Escape') close();
  }
  document.addEventListener('keydown', onKeydown);
  let backdropMousedown = false;
  overlay.addEventListener('mousedown', (e) => { backdropMousedown = e.target === overlay; });
  overlay.addEventListener('click', (e) => { if (e.target === overlay && backdropMousedown) close(); });

  const closeX = schedEl('button', 'site-modal-close', '✕');
  closeX.type = 'button';
  closeX.setAttribute('aria-label', 'Luk');
  closeX.addEventListener('click', close);
  modal.appendChild(closeX);
  modal.appendChild(schedEl('h2', null, 'Revyster ' + rangeLabel));

  const body = schedEl('div', 'sched-free-body');
  modal.appendChild(body);
  const open = { free: true, busy: false };

  const row = (name, detail) => {
    const el = schedEl('div', 'sched-free-row');
    el.appendChild(schedEl('span', 'sched-free-name', name));
    if (detail) el.appendChild(schedEl('span', 'sched-free-detail', detail));
    return el;
  };

  // Same section markup as the cell editor's Roller / Andre revyster.
  const section = (key, title, names, detailFor) => {
    const sec = schedEl('div', 'import-act-section');
    const header = schedEl('div', 'import-act-header');
    header.setAttribute('role', 'button');
    header.setAttribute('aria-expanded', String(open[key]));
    header.tabIndex = 0;
    const toggle = () => { open[key] = !open[key]; render(); };
    header.onclick = toggle;
    header.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    };
    header.appendChild(schedEl('span', 'import-chevron', open[key] ? '▾' : '▸'));
    header.appendChild(schedEl('span', 'picker-act-label', title));
    header.appendChild(schedEl('span', 'import-act-count', String(names.length)));
    sec.appendChild(header);
    if (open[key]) {
      const list = schedEl('div', 'sched-free-list');
      if (!names.length) list.appendChild(schedEl('div', 'sched-free-empty', 'Ingen'));
      for (const n of names) list.appendChild(row(n, detailFor(n)));
      sec.appendChild(list);
    }
    return sec;
  };

  function render() {
    body.replaceChildren(
      section('free', 'Frie revyster', free, (n) => {
        const parts = schedAbsenceWithin(n, start, end);
        if (parts === null) return '(fraværende)';
        return parts.length ? '(fraværende ' + parts.join(', ') + ')' : '';
      }),
      section('busy', 'Optagede revyster', busyNames, (n) => busy.get(n).join(', ')),
    );
  }
  render();

  const actions = schedEl('div', 'login-actions');
  const closeBtn = schedEl('button', 'site-btn-warm', 'Luk');
  closeBtn.type = 'button';
  closeBtn.addEventListener('click', close);
  actions.appendChild(closeBtn);
  modal.appendChild(actions);

  overlay.appendChild(modal);
  document.body.appendChild(overlay);
}

// ── Lokalebooking → Lokaler field ─────────────────────────
// The button on the "Lokaler (ét per linje)" line opens a modal showing,
// per rehearsal/show day, the rooms booked in Koordinator's Lokalebooking
// sheet (data/lokaler.json — every room whose cell for that date isn't
// blank). "Hent" replaces the Lokaler field with that day's rooms, in the
// sheet's order. The day columns are a copy of koordinator.js's
// koordLokalerDays() (this page doesn't load koordinator.js or
// site-utils.js): every `ove`/`forestilling` day in the current rolling
// half-year (or Lokalebooking's chosen Fra/Til window), plus the day
// after the last show ("Rengøring").
const SCHED_WEEKDAYS_SHORT = ['man', 'tir', 'ons', 'tor', 'fre', 'lør', 'søn'];

// Same localStorage shadow site-utils.js's siteLoadOverride() reads, so a
// Koordinator/Kalender save shows up here in the same browser.
function schedLoadOverride(resource) {
  try {
    const raw = localStorage.getItem(`matrevy-override-${resource}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.savedAt !== 'number' || Date.now() - parsed.savedAt > MANUS_OVERRIDE_TTL_MS) return null;
    return parsed.data;
  } catch (e) {
    return null;
  }
}

function schedLokalerDoc() {
  const doc = schedLoadOverride('lokaler') || (typeof LOKALER_DATA !== 'undefined' ? LOKALER_DATA : null) || {};
  return {
    rooms: Array.isArray(doc.rooms) ? doc.rooms : [],
    // PHP's json_encode writes an empty map as [] — treat it as {}.
    bookings: (doc.bookings && !Array.isArray(doc.bookings)) ? doc.bookings : {},
    range: doc.range || null,
  };
}

function schedCalendarEvents() {
  const override = schedLoadOverride('calendar');
  if (Array.isArray(override)) return override;
  return (typeof CALENDAR_DATA !== 'undefined' && Array.isArray(CALENDAR_DATA)) ? CALENDAR_DATA : [];
}

// Always from parts — new Date('YYYY-MM-DD') parses as UTC.
function schedParseIsoDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function schedIsoDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function schedAddDays(iso, n) {
  const d = schedParseIsoDate(iso);
  d.setDate(d.getDate() + n);
  return schedIsoDate(d);
}

// `chosen` is Lokalebooking's admin-picked {start, end}; without one, the
// current rolling half-year.
function schedLokalerDays(chosen) {
  const today = schedIsoDate(new Date());
  const year = today.slice(0, 4);
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const range = (chosen && iso.test(chosen.start || '') && iso.test(chosen.end || '') && chosen.start <= chosen.end)
    ? chosen
    : Number(today.slice(5, 7)) <= 6
      ? { start: `${year}-01-01`, end: `${year}-06-30` }
      : { start: `${year}-07-01`, end: `${year}-12-31` };
  const byDate = new Map();
  const addTitle = (date, title) => {
    if (!byDate.has(date)) byDate.set(date, []);
    const titles = byDate.get(date);
    if (title && !titles.includes(title)) titles.push(title);
  };
  let lastShow = '';
  schedCalendarEvents().forEach((ev) => {
    if (!ev || (ev.category !== 'ove' && ev.category !== 'forestilling') || !ev.date) return;
    const end = (ev.endDate && ev.endDate >= ev.date) ? ev.endDate : ev.date;
    let date = ev.date;
    for (let i = 0; i < 62 && date <= end; i++, date = schedAddDays(date, 1)) {
      if (date < range.start || date > range.end) continue;
      addTitle(date, (ev.title || '').trim());
      if (ev.category === 'forestilling' && date > lastShow) lastShow = date;
    }
  });
  if (lastShow) addTitle(schedAddDays(lastShow, 1), 'Rengøring');
  return Array.from(byDate.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, titles]) => ({ date, titles }));
}

// [{name, note}] in the sheet's room order; `note` is the cell's text when
// it says more than a plain "x" (e.g. "Matkantinen").
function schedBookedRooms(doc, date) {
  const booked = [];
  doc.rooms.forEach((room) => {
    const name = (room.name || '').trim();
    const cells = doc.bookings[room.id];
    const value = cells && typeof cells[date] === 'string' ? cells[date].trim() : '';
    if (!name || !value) return;
    booked.push({ name, note: value.toLowerCase() === 'x' ? '' : value });
  });
  return booked;
}

function schedEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// A modal of day columns (Lokalebooking, Fravær): `itemsFor(date)` gives
// that day's [{label, note, warn}] (warn = shown in red, not fetched),
// `onFetch(items)` runs on the day's "Hent", which is disabled when no
// item is usable. Starts scrolled to today (or the next day).
// With no days, `emptyText` is shown instead (also used for an error).
function schedOpenDayStripModal({ title, days, itemsFor, emptyItemText, onFetch,
  emptyText = 'Ingen øvedage i kalenderen i den valgte periode.' }) {
  const overlay = schedEl('div', 'login-overlay');
  const modal = schedEl('div', 'login-modal site-modal sched-lok-modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', title);

  function close() {
    document.removeEventListener('keydown', onKeydown);
    overlay.remove();
  }
  function onKeydown(e) {
    if (e.key === 'Escape') close();
  }
  document.addEventListener('keydown', onKeydown);
  // Only a click whose mousedown also landed on the backdrop closes it.
  let backdropMousedown = false;
  overlay.addEventListener('mousedown', (e) => { backdropMousedown = e.target === overlay; });
  overlay.addEventListener('click', (e) => { if (e.target === overlay && backdropMousedown) close(); });

  const closeX = schedEl('button', 'site-modal-close', '✕');
  closeX.type = 'button';
  closeX.setAttribute('aria-label', 'Luk');
  closeX.addEventListener('click', close);
  modal.appendChild(closeX);
  modal.appendChild(schedEl('h2', null, title));

  if (!days.length) {
    modal.appendChild(schedEl('p', 'sched-lok-empty', emptyText));
  }

  const strip = schedEl('div', 'sched-lok-days');
  const today = schedIsoDate(new Date());
  let firstUpcoming = null;
  days.forEach((day) => {
    const col = schedEl('div', 'sched-lok-day');
    if (!firstUpcoming && day.date >= today) firstUpcoming = col;

    const head = schedEl('div', 'sched-lok-day-head');
    day.titles.forEach((t) => head.appendChild(schedEl('div', 'sched-lok-day-title', t)));
    head.title = day.titles.join(' · ');
    const d = schedParseIsoDate(day.date);
    head.appendChild(schedEl('div', 'sched-lok-day-date',
      `${SCHED_WEEKDAYS_SHORT[(d.getDay() + 6) % 7]} ${d.getDate()}/${d.getMonth() + 1}`));
    col.appendChild(head);

    const items = itemsFor(day.date);
    const usable = items.filter((item) => !item.warn);
    const list = schedEl('ul', 'sched-lok-rooms');
    items.forEach((item) => {
      const li = schedEl('li', 'sched-lok-room' + (item.warn ? ' sched-lok-warn' : ''), item.label);
      if (item.note) li.appendChild(schedEl('div', 'sched-lok-note', item.note));
      if (item.warn) li.appendChild(schedEl('div', 'sched-lok-note sched-lok-warn-note', item.warn));
      list.appendChild(li);
    });
    if (!items.length) list.appendChild(schedEl('li', 'sched-lok-none', emptyItemText));
    col.appendChild(list);

    const fetchBtn = schedEl('button', 'btn-secondary sched-lok-fetch', 'Hent');
    fetchBtn.type = 'button';
    fetchBtn.disabled = !usable.length;
    fetchBtn.addEventListener('click', () => {
      close();
      onFetch(usable);
    });
    col.appendChild(fetchBtn);
    strip.appendChild(col);
  });
  if (days.length) modal.appendChild(strip);

  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  // Start at today (or the next rehearsal day) rather than at the first day
  // of the half-year.
  if (firstUpcoming) strip.scrollLeft = firstUpcoming.offsetLeft - strip.offsetLeft;
  else strip.scrollLeft = strip.scrollWidth;
}

function openLokalebookingModal() {
  const doc = schedLokalerDoc();
  schedOpenDayStripModal({
    title: 'Lokalebooking',
    days: schedLokalerDays(doc.range),
    itemsFor: (date) => schedBookedRooms(doc, date).map((room) => ({ label: room.name, note: room.note })),
    emptyItemText: 'Ingen lokaler booket',
    onFetch(items) {
      const field = document.getElementById('input-rooms');
      field.value = items.map((item) => item.label).join('\n');
      saveState();
      field.focus();
    },
  });
}

// ── Fravær → Fraværende revyster ──────────────────────────
// Koordinator's Fravær sheet (data/fravaer.json: people × dates, free text
// like "14:00 - 16:00", mostly imported from the Fravær form). Same day
// columns as Lokalebooking. "Hent" replaces state.absentees with that
// day's absences (undoable with Ctrl+Z); a name not on the cast roster or
// a time that can't be read is shown in red and left out.
// The sheet isn't public: only boss and up see the button, and it's read
// with the login each time (resource_read, boss-level on the server).
async function schedReadFravaer() {
  const auth = getSiteAuth();
  if (siteIsFileProtocol() || !auth || !auth.password) {
    return { ok: false, message: 'Fravær kan kun hentes på matematikrevy.dk.' };
  }
  let res;
  let data = null;
  try {
    res = await fetch(SITE_API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resource_read', password: auth.password, resource: 'fravaer' }),
    });
  } catch (e) {
    return { ok: false, message: 'Kunne ikke oprette forbindelse til serveren. Tjek din internetforbindelse.' };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, message: 'Forkert eller utilstrækkelig adgangskode. Log ind igen.' };
  }
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok || !data || data.ok !== true) {
    return { ok: false, message: 'Fraværet kunne ikke hentes. Prøv igen senere.' };
  }
  const doc = data.data || {};
  return { ok: true, rows: Array.isArray(doc.rows) ? doc.rows : [] };
}

// "14", "14:30", "14.30", "1430", "930" → minutes since midnight, or null.
function schedParseClock(text) {
  const m = String(text).trim().match(/^(\d{1,2})(?:[:.](\d{2})|(\d{2}))?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2] || m[3] || 0);
  if (h > 24 || min > 59 || (h === 24 && min > 0)) return null;
  return h * 60 + min;
}

// One sheet cell → {start, end} in minutes, or null when it can't be read.
// Two times = that interval; "fra/efter 15" = from then on; "til/indtil
// 13" = until then; "x"/"hele dagen" = the whole rehearsal day.
function schedParseAbsenceText(text) {
  const t = String(text || '').trim().toLowerCase().replace(/\s*kl\.?\s*/g, ' ').trim();
  if (!t) return null;
  const dayStart = timeToMinutes(document.getElementById('input-start').value || '');
  const dayEnd = timeToMinutes(document.getElementById('input-end').value || '');
  const from = Number.isFinite(dayStart) ? dayStart : 0;
  const to = Number.isFinite(dayEnd) && dayEnd > from ? dayEnd : 24 * 60;
  if (/^(x|hele( dagen)?|heldags|hele øvedagen)$/.test(t)) return { start: from, end: to };
  const clock = '(\\d{1,2}(?:[:.]\\d{2}|\\d{2})?)';
  let m = t.match(new RegExp(`^(?:fra\\s*)?${clock}\\s*(?:-|–|—|til)\\s*${clock}$`));
  if (m) {
    const start = schedParseClock(m[1]);
    const end = schedParseClock(m[2]);
    return (start !== null && end !== null && start < end) ? { start, end } : null;
  }
  m = t.match(new RegExp(`^(?:fra|efter)\\s*${clock}(?:\\s*-)?$`)) || t.match(new RegExp(`^${clock}\\s*-$`));
  if (m) {
    const start = schedParseClock(m[1]);
    return (start !== null && start < 24 * 60) ? { start, end: Math.max(to, start + 1) } : null;
  }
  m = t.match(new RegExp(`^(?:til|indtil|før)\\s*${clock}$`)) || t.match(new RegExp(`^-\\s*${clock}$`));
  if (m) {
    const end = schedParseClock(m[1]);
    return (end !== null && end > 0) ? { start: Math.min(from, end - 1), end } : null;
  }
  return null;
}

async function openFravaerModal() {
  const btn = document.getElementById('btn-fravaer');
  btn.disabled = true;
  const doc = await schedReadFravaer();
  btn.disabled = false;
  if (!doc.ok) {
    schedOpenDayStripModal({ title: 'Fravær', days: [], emptyText: doc.message });
    return;
  }
  const castByKey = new Map((state.allCast || []).map((c) => [c.name.trim().toLowerCase(), c.name]));
  schedOpenDayStripModal({
    title: 'Fravær',
    days: schedLokalerDays(schedLokalerDoc().range),
    itemsFor(date) {
      const items = [];
      doc.rows.forEach((row) => {
        const days = (row.days && !Array.isArray(row.days)) ? row.days : {};
        const text = typeof days[date] === 'string' ? days[date].trim() : '';
        const label = (row.name || '').trim();
        if (!text || !label) return;
        const name = castByKey.get(label.toLowerCase());
        const range = schedParseAbsenceText(text);
        let warn = '';
        if (!name) warn = 'Ikke på rollelisten';
        else if (!range) warn = 'Tiden kunne ikke læses';
        items.push({ label, note: text, warn, name, range });
      });
      return items.sort((a, b) => a.label.localeCompare(b.label, 'da'));
    },
    emptyItemText: 'Intet fravær',
    onFetch(items) {
      state.absentees = items.map((item) => ({ name: item.name, start: item.range.start, end: item.range.end }));
      closeAbsentForm();
      renderAbsentList();
      renderGrid();
      saveState();
    },
  });
}

// ── Scene sidebar ─────────────────────────────────────────
function renderSceneSidebar() {
  const placedCounts = getPlacedSceneCounts();

  const container = document.getElementById('scene-list');
  container.innerHTML = '';
  if (schedManusHidden) { container.appendChild(schedManusHiddenNote()); return; }

  // Group by act (custom scenes never show in this sidebar)
  const byAct = {};
  for (const scene of state.scenes) {
    if (scene.custom) continue;
    if (!byAct[scene.actLabel]) byAct[scene.actLabel] = [];
    byAct[scene.actLabel].push(scene);
  }

  for (const [actLabel, scenes] of Object.entries(byAct)) {
    const header = document.createElement('div');
    header.className = 'picker-act-label';
    header.textContent = actLabel;
    container.appendChild(header);

    for (const scene of scenes) {
      const isPlaced = isSceneFullyPlaced(scene, placedCounts);
      const chip = document.createElement('div');
      chip.className = 'scene-chip' + (isPlaced ? ' placed' : '');
      chip.dataset.id = scene.id;
      chip.draggable = true;
      chip.ondragstart = () => startDrag(scene.id, null, null);

      // Priority badge — read-only, sourced from data/scenes.json (set via
      // the Stjerneark page, not editable here).
      const prioSpan = schedPriorityBadge(scene.priority);

      const nameSpan = document.createElement('span');
      nameSpan.className = 'chip-name';
      nameSpan.textContent = scene.name;

      chip.appendChild(prioSpan);
      chip.appendChild(nameSpan);
      if (scene.repeat) {
        const repeatSpan = document.createElement('span');
        repeatSpan.className = 'chip-repeat-tag';
        repeatSpan.textContent = '↻';
        repeatSpan.title = 'Skal øves igen dagen efter';
        chip.appendChild(repeatSpan);
      }
      container.appendChild(chip);
    }
  }
}

// ── Absentees ─────────────────────────────────────────────
function getSlotRange(si) {
  const slot = state.slots[si];
  if (!slot) return null;
  if (slot.endMinutes !== undefined) return { start: slot.startMinutes, end: slot.endMinutes };
  // Legacy localStorage snapshot from before slots carried their own endMinutes.
  const segmentMinutes = parseInt(document.getElementById('input-segment').value, 10) || 30;
  const nextStart = state.slots[si + 1] ? state.slots[si + 1].startMinutes : undefined;
  const end = nextStart !== undefined ? nextStart : slot.startMinutes + segmentMinutes;
  return { start: slot.startMinutes, end };
}

function isPersonCrossedOutAtCell(name, cell) {
  return !!(cell && cell.crossedOutCast && cell.crossedOutCast.includes(name));
}

function isPersonAbsentAtSlot(name, si) {
  const range = getSlotRange(si);
  if (!range) return false;
  return state.absentees.some(a =>
    a.name === name && a.start < range.end && a.end > range.start);
}

function renderAbsentList() {
  const container = document.getElementById('absent-list');
  container.innerHTML = '';
  if (!state.absentees.length) {
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = 'Ingen registreret fravær.';
    container.appendChild(hint);
    return;
  }
  state.absentees.forEach((a, i) => {
    const row = document.createElement('div');
    row.className = 'absent-row';

    const nameEl = document.createElement('span');
    nameEl.className = 'absent-row-name';
    nameEl.textContent = a.name;

    const timeEl = document.createElement('span');
    timeEl.className = 'absent-row-time';
    timeEl.textContent = minutesToTime(a.start) + '-' + minutesToTime(a.end);

    const rmBtn = document.createElement('button');
    rmBtn.className = 'absent-remove-btn';
    rmBtn.textContent = '✕';
    rmBtn.title = 'Fjern fravær';
    rmBtn.onclick = () => removeAbsence(i);

    row.append(nameEl, timeEl, rmBtn);
    container.appendChild(row);
  });
}

function openAbsentForm() {
  const options = [
    { value: '', label: 'Vælg revyster…' },
    ...state.allCast.map(c => ({ value: c.name, label: c.name })),
  ];
  const nameField = schedCreateDropdownField(options, '');
  nameField.id = 'absent-form-name';
  document.getElementById('absent-form-name').replaceWith(nameField);
  document.getElementById('absent-form-start').value =
    document.getElementById('input-start').value || '10:00';
  document.getElementById('absent-form-end').value =
    document.getElementById('input-end').value || '17:00';
  document.getElementById('absent-form').style.display = 'block';
  document.getElementById('btn-add-absent').style.display = 'none';
}

function closeAbsentForm() {
  document.getElementById('absent-form').style.display = 'none';
  document.getElementById('btn-add-absent').style.display = 'block';
}

function addAbsence() {
  const name     = document.getElementById('absent-form-name').value;
  const startVal = document.getElementById('absent-form-start').value;
  const endVal   = document.getElementById('absent-form-end').value;
  if (!name) { alert('Vælg en revyster.'); return; }
  if (!startVal || !endVal) { alert('Udfyld start- og sluttidspunkt.'); return; }
  const start = timeToMinutes(startVal);
  const end   = timeToMinutes(endVal);
  if (start >= end) { alert('Sluttidspunktet skal være efter starttidspunktet.'); return; }

  state.absentees.push({ name, start, end });
  closeAbsentForm();
  renderAbsentList();
  renderGrid();
  saveState();
}

function removeAbsence(i) {
  state.absentees.splice(i, 1);
  renderAbsentList();
  renderGrid();
  saveState();
}

// ── Attention section: who's missing from today's plan ────
// Shown below the built grid — flags revyster (from the full state.allCast
// roster, same list Fravær picks from) who have no placement anywhere in
// today's schedule, and, among everyone who does, anyone with nothing
// scheduled on one side of the 13:00 split. Reuses getCellCastNames (the
// same "who's actually on this placement" resolution conflict detection
// uses) filtered for crossed-out names, so a crossed-out placement doesn't
// count as activity — matching what the grid itself visibly shows.
const SCHED_ATTENTION_SPLIT_MINUTES = 13 * 60;

function computeAttentionLists() {
  const activeRanges = new Map(); // name -> [{start,end}, ...]
  state.grid.forEach((row, si) => {
    const range = getSlotRange(si);
    if (!range) return;
    row.forEach((_, ri) => {
      const cell = schedCellAt(si, ri);
      if (!cell) return;
      const names = getCellCastNames(cell).filter(n => !isPersonCrossedOutAtCell(n, cell));
      for (const name of names) {
        if (!activeRanges.has(name)) activeRanges.set(name, []);
        activeRanges.get(name).push(range);
      }
    });
  });

  const noActivity = [];
  const noMorning = [];
  const noAfternoon = [];

  for (const c of state.allCast) {
    const ranges = activeRanges.get(c.name);
    if (!ranges || !ranges.length) { noActivity.push(c.name); continue; }
    const hasMorning = ranges.some(r => r.start < SCHED_ATTENTION_SPLIT_MINUTES);
    const hasAfternoon = ranges.some(r => r.end > SCHED_ATTENTION_SPLIT_MINUTES);
    if (!hasMorning) noMorning.push(c.name);
    if (!hasAfternoon) noAfternoon.push(c.name);
  }

  return { noActivity, noMorning, noAfternoon };
}

function renderAttentionSection() {
  const container = document.getElementById('sched-attention');
  if (!container) return;
  container.innerHTML = '';
  if (!state.grid.length || !state.allCast.length) return;

  const { noActivity, noMorning, noAfternoon } = computeAttentionLists();
  const groups = [
    { title: 'Ingen aktivitet i dag', names: noActivity, danger: true },
    { title: 'Ingen scener før kl. 13', names: noMorning },
    { title: 'Ingen scener efter kl. 13', names: noAfternoon },
  ];

  const heading = document.createElement('div');
  heading.className = 'sched-attention-heading';
  heading.textContent = 'Opmærksomhed';
  container.appendChild(heading);

  if (groups.every(g => !g.names.length)) {
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = 'Alle revyster har aktivitet både før og efter kl. 13.';
    container.appendChild(hint);
    return;
  }

  const groupsEl = document.createElement('div');
  groupsEl.className = 'sched-attention-groups';
  container.appendChild(groupsEl);

  for (const g of groups) {
    if (!g.names.length) continue;
    const box = document.createElement('div');
    box.className = 'sched-attention-group' + (g.danger ? ' sched-attention-group-danger' : '');

    const title = document.createElement('div');
    title.className = 'sched-attention-group-title';
    title.textContent = `${g.title} (${g.names.length})`;
    box.appendChild(title);

    const names = document.createElement('div');
    names.className = 'sched-attention-names';
    names.textContent = [...g.names].sort((a, b) => a.localeCompare(b, 'da')).join(', ');
    box.appendChild(names);

    groupsEl.appendChild(box);
  }
}

// ── Scene picker modal ────────────────────────────────────
let pickerSlot = null;        // slot index (si) the picker is open for
let pickerRoom = null;        // room index (ri) that was clicked to open the picker, if any
let pickerSelected = new Set(); // set of sceneIds currently selected
let pickerMode = 'list';      // 'list' | 'rekvisitten' | 'edit-cell' (cast-selection sub-views)
let rekvisittenCastSelected = new Set(); // cast names selected in the Rekvisitten sub-view
let cellEditCastSelected = new Set(); // cast names selected in the per-cell editor sub-view
let cellEditCrossedOut = new Set(); // subset of cellEditCastSelected that's crossed out (Roller rows only)

function openPicker(si, ri = null) {
  pickerSlot = si;
  pickerRoom = ri;
  pickerMode = 'list';
  pickerSelected = new Set();
  rekvisittenCastSelected = new Set();
  cellEditCastSelected = new Set();
  cellEditCrossedOut = new Set();
  document.getElementById('picker-title').textContent = 'Vælg scener';
  _updatePickerFooter();
  document.getElementById('picker-overlay').style.display = 'flex';
  renderPickerList();
  document.getElementById('picker-list').scrollTop = 0;
}

function closePicker() {
  document.getElementById('picker-overlay').style.display = 'none';
  pickerSlot = null;
  pickerRoom = null;
  pickerMode = 'list';
  pickerSelected = new Set();
  rekvisittenCastSelected = new Set();
  cellEditCastSelected = new Set();
  cellEditCrossedOut = new Set();
  slotTimeStartField = null;
  slotTimeEndField = null;
  slotTimeMode = 'edit';
  slotSplitFields = null;
  slotSplitDefaults = null;
}

// Parts of the same scene selected together collapse into one placement:
// the first part's id (in SCHED_PARTS order), the rest in pairedSceneIds,
// and the union of their default casts. Skuespil + Dans together also takes
// everyone else in the scene but Statist/Ninja, as that merge always has.
// Everything else passes through as a plain { sceneId } placement.
function collapseScenePartGroups(sceneIds) {
  const groups = new Map(); // baseId (or own id) -> [part, ...]
  for (const id of sceneIds) {
    const scene = getSceneById(id);
    if (!scene) continue;
    const key = scene.baseId || scene.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(scene);
  }
  const placements = [];
  for (const parts of groups.values()) {
    if (parts.length === 1) { placements.push({ sceneId: parts[0].id }); continue; }
    parts.sort((x, y) => x.partIds.indexOf(x.id) - y.partIds.indexOf(y.id));
    const names = parts.flatMap(p => filteredCastNames(p));
    const keys = parts.map(p => p.partKey);
    if (keys.includes('skuespil') && keys.includes('dans')) {
      const main = parts[0];
      const dans = parts.find(p => p.partKey === 'dans');
      const isSong = schedSceneIsSong(main);
      for (const c of [...main.cast, ...dans.cast]) {
        const category = classifyOrKeep(c.role, isSong, true);
        if (category !== 'Statist' && category !== 'Ninja') names.push(c.name);
      }
    }
    placements.push({
      sceneId: parts[0].id,
      customCast: [...new Set(names)],
      pairedSceneIds: parts.slice(1).map(p => p.id),
    });
  }
  return placements;
}

function confirmPicker() {
  if (pickerMode === 'rekvisitten') { confirmRekvisitten(); return; }
  if (pickerMode === 'edit-cell')  { confirmCellEditor(); return; }
  if (pickerMode === 'edit-scenemode') { confirmScenemodeTextEditor(); return; }
  if (pickerMode === 'edit-slot-time') { confirmSlotTimeEditor(); return; }
  if (pickerSlot === null || !pickerSelected.size) return;
  const placements = collapseScenePartGroups([...pickerSelected]);

  // A single placement goes straight into the room that was clicked, if any.
  if (placements.length === 1 && pickerRoom !== null && !state.grid[pickerSlot][pickerRoom]) {
    state.grid[pickerSlot][pickerRoom] = placements[0];
  } else {
    // Multiple placements: find empty rooms in this slot, fill left-to-right.
    const emptyRooms = [];
    for (let ri = 0; ri < state.rooms.length; ri++) {
      if (!state.grid[pickerSlot][ri]) emptyRooms.push(ri);
    }
    placements.forEach((placement, idx) => {
      if (idx >= emptyRooms.length) return;
      state.grid[pickerSlot][emptyRooms[idx]] = placement;
    });
  }

  renderGrid();
  renderSceneSidebar();
  saveState();
  closePicker();
}

// ── Rekvisitten: pick the cast working props for this slot ─
function openRekvisittenCastPicker() {
  pickerMode = 'rekvisitten';
  rekvisittenCastSelected = new Set();
  document.getElementById('picker-title').textContent = 'Vælg hold til Rekvisitten';
  _updatePickerFooter();
  renderRekvisittenCastList();
}

function renderRekvisittenCastList() {
  const container = document.getElementById('picker-list');
  container.innerHTML = '';

  const back = document.createElement('div');
  back.className = 'picker-back';
  back.textContent = '← Tilbage til scener';
  back.onclick = () => {
    pickerMode = 'list';
    document.getElementById('picker-title').textContent = 'Vælg scener';
    _updatePickerFooter();
    renderPickerList();
  };
  container.appendChild(back);

  // Cast already occupied elsewhere in this slot can't also work Rekvisitten
  // (crossed-out members are exempted — crossing out frees them up).
  const occupied = new Set();
  for (let ri = 0; ri < state.rooms.length; ri++) {
    const cell = schedCellAt(pickerSlot, ri);
    if (cell) getCellCastNames(cell).filter(n => !isPersonCrossedOutAtCell(n, cell)).forEach(n => occupied.add(n));
  }
  // Also fold in cast from scenes selected-but-not-yet-confirmed in this same
  // picker visit — mirrors getPickerConflictNames's pattern for the reverse
  // case (a candidate scene checked against other selected-but-unconfirmed
  // scenes).
  for (const selId of pickerSelected) {
    const sel = getSceneById(selId);
    if (sel) sel.cast.forEach(c => occupied.add(c.name));
  }

  const names = state.allCast.map(c => c.name);

  for (const name of names) {
    const isOccupied = occupied.has(name);
    const isAbsent = isPersonAbsentAtSlot(name, pickerSlot);
    const isUnavailable = isOccupied || isAbsent;
    const isSelected = rekvisittenCastSelected.has(name);

    let cls = 'picker-item';
    if (isSelected) cls += ' picker-selected';
    if (isUnavailable) cls += ' picker-at-cap';

    const item = document.createElement('div');
    item.className = cls;

    const nameSpan = document.createElement('span');
    nameSpan.style.flex = '1';
    nameSpan.textContent = name + (isOccupied ? ' (optaget)' : isAbsent ? ' (fraværende)' : '');
    item.appendChild(nameSpan);

    if (!isUnavailable) {
      item.onclick = () => {
        if (rekvisittenCastSelected.has(name)) rekvisittenCastSelected.delete(name);
        else rekvisittenCastSelected.add(name);
        _updatePickerFooter();
        renderRekvisittenCastList();
      };
    }

    container.appendChild(item);
  }
}

function confirmRekvisitten() {
  if (pickerSlot === null || !rekvisittenCastSelected.size) return;

  let targetRoom = (pickerRoom !== null && !state.grid[pickerSlot][pickerRoom]) ? pickerRoom : null;
  if (targetRoom === null) {
    for (let ri = 0; ri < state.rooms.length; ri++) {
      if (!state.grid[pickerSlot][ri]) { targetRoom = ri; break; }
    }
  }
  if (targetRoom === null) { closePicker(); return; }

  state.grid[pickerSlot][targetRoom] = { sceneId: REKVISITTEN_ID, customCast: [...rekvisittenCastSelected] };

  renderGrid();
  renderSceneSidebar();
  saveState();
  closePicker();
}

// ── Per-cell cast editor: cross out present cast or add extras ─
let cellEditorRolesOpen = true;   // "Roller" (scene's own cast) — open by default
let cellEditorOthersOpen = false; // "Andre revyster" (rest of the roster) — closed by default

function openCellEditor(si, ri) {
  pickerSlot = si;
  pickerRoom = ri;
  pickerMode = 'edit-cell';
  const cell = state.grid[si][ri];
  cellEditCastSelected = new Set(getDisplayCastNames(cell));
  cellEditCrossedOut = new Set((cell && cell.crossedOutCast) || []);
  const scene = cell ? getSceneById(cell.sceneId) : null;
  cellEditorRolesOpen = true;
  // Rekvisitten has no fixed cast — "Roller" would be empty, so open "Andre
  // revyster" by default there instead of making the coordinator expand it.
  cellEditorOthersOpen = !!(scene && scene.id === REKVISITTEN_ID);
  document.getElementById('picker-title').textContent =
    'Rediger' + (scene ? ' (' + schedCellName(cell) + ')' : '');
  _updatePickerFooter();
  document.getElementById('picker-overlay').style.display = 'flex';
  renderCellEditorList();
}

// Cast belonging to a scene, each with its classified role category — the
// "Roller" section. Always the whole scene's cast (every part), whichever
// part(s) this cell holds: they're still one scene. A scene with a Sang
// part also lists the Sangboss, right after the instruktør(er), so they can
// be added or crossed out like the rest.
function getSceneCastWithRoles(scene) {
  const isSong = schedSceneIsSong(scene);
  const isDans = !!(scene.types && scene.types.includes('dans'));
  const seen = new Set();
  const result = [];
  for (const c of scene.fullCast || scene.cast || []) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);
    result.push({ name: c.name, category: classifyOrKeep(c.role, isSong, isDans) });
  }
  const hasSang = (scene.partIds || []).some(id => (getSceneById(id) || {}).partKey === 'sang');
  if (schedSangbossName && hasSang && !seen.has(schedSangbossName)) {
    let at = 0;
    result.forEach((c, i) => { if (c.category === 'Instruktør') at = i + 1; });
    result.splice(at, 0, { name: schedSangbossName, category: 'Sangboss' });
  }
  return result;
}

function renderCellEditorList() {
  const container = document.getElementById('picker-list');
  container.innerHTML = '';

  const cell = state.grid[pickerSlot][pickerRoom];
  const scene = cell ? getSceneById(cell.sceneId) : null;

  // Cast occupied in OTHER cells of this slot (not the cell being edited).
  // Crossed-out members of an other cell are exempted — crossing out frees
  // them up to be picked here instead.
  // A stretched placement checks every row it covers.
  const editRows = schedSpanRows(pickerSlot, pickerRoom);
  const occupied = new Set();
  for (const s of editRows) {
    for (let ri2 = 0; ri2 < state.rooms.length; ri2++) {
      if (ri2 === pickerRoom) continue;
      const other = schedCellAt(s, ri2);
      if (other) getCellCastNames(other).filter(n => !isPersonCrossedOutAtCell(n, other)).forEach(n => occupied.add(n));
    }
  }

  // isRollerRow: default-cast ("Roller") rows cross out instead of being
  // fully removed once active — mirroring Fravær, a crossed-out person stays
  // shown (struck through) and is exempted from conflict checks rather than
  // disappearing. "Andre revyster" rows keep the plain binary add/remove
  // toggle, since cross-out only applies to people actually in the scene.
  const makeRow = (name, roleLabel, isRollerRow) => {
    const isOccupied = occupied.has(name);
    const isAbsent = editRows.some(s => isPersonAbsentAtSlot(name, s));
    const isSelected = cellEditCastSelected.has(name);
    const isCrossedOut = isRollerRow && cellEditCrossedOut.has(name);
    // Someone already in THIS cell must remain clickable even if now flagged
    // occupied/absent elsewhere — otherwise the coordinator could never
    // toggle the very person this editor exists to let them cross out.
    const isUnavailable = (isOccupied || isAbsent) && !isSelected;

    let cls = 'picker-item';
    if (isCrossedOut) cls += ' picker-crossed-out';
    else if (isSelected) cls += ' picker-selected';
    if (isUnavailable) cls += ' picker-at-cap';

    const item = document.createElement('div');
    item.className = cls;

    const nameSpan = document.createElement('span');
    nameSpan.style.flex = '1';
    const suffix = isCrossedOut ? ' (overstreget)' : isOccupied ? ' (optaget)' : isAbsent ? ' (fraværende)' : '';
    nameSpan.textContent = name + (roleLabel ? ` (${roleLabel})` : '') + suffix;
    item.appendChild(nameSpan);

    if (!isUnavailable) {
      item.onclick = () => {
        if (isRollerRow) {
          if (!isSelected) {
            // Not yet part of the placement (e.g. a Statist not shown by
            // default) — first click adds them, active.
            cellEditCastSelected.add(name);
          } else if (cellEditCrossedOut.has(name)) {
            cellEditCrossedOut.delete(name);
          } else {
            cellEditCrossedOut.add(name);
          }
        } else {
          if (cellEditCastSelected.has(name)) cellEditCastSelected.delete(name);
          else cellEditCastSelected.add(name);
        }
        _updatePickerFooter();
        renderCellEditorList();
      };
    }
    return item;
  };

  const sceneCast = scene ? getSceneCastWithRoles(scene) : [];
  const sceneNames = new Set(sceneCast.map(c => c.name));
  const otherNames = state.allCast.map(c => c.name).filter(n => !sceneNames.has(n));

  const renderSection = (title, open, setOpen, count, renderBody) => {
    const section = document.createElement('div');
    section.className = 'import-act-section';

    const header = document.createElement('div');
    header.className = 'import-act-header';
    header.onclick = () => { setOpen(!open); renderCellEditorList(); };

    const chevron = document.createElement('span');
    chevron.className = 'import-chevron';
    chevron.textContent = open ? '▾' : '▸';
    header.appendChild(chevron);

    const label = document.createElement('span');
    label.className = 'picker-act-label';
    label.textContent = title;
    header.appendChild(label);

    const countEl = document.createElement('span');
    countEl.className = 'import-act-count';
    countEl.textContent = count;
    header.appendChild(countEl);

    section.appendChild(header);
    if (open) renderBody(section);
    container.appendChild(section);
  };

  renderSection('Roller', cellEditorRolesOpen, v => { cellEditorRolesOpen = v; }, sceneCast.length,
    section => { for (const c of sceneCast) section.appendChild(makeRow(c.name, c.category, true)); });

  renderSection('Andre revyster', cellEditorOthersOpen, v => { cellEditorOthersOpen = v; }, otherNames.length,
    section => { for (const name of otherNames) section.appendChild(makeRow(name, null, false)); });
}

function confirmCellEditor() {
  if (pickerSlot === null || pickerRoom === null || !cellEditCastSelected.size) return;
  const cell = state.grid[pickerSlot][pickerRoom];
  if (!cell) { closePicker(); return; }
  cell.customCast = [...cellEditCastSelected];
  const crossed = [...cellEditCrossedOut].filter(n => cellEditCastSelected.has(n));
  if (crossed.length) cell.crossedOutCast = crossed; else delete cell.crossedOutCast;
  renderGrid();
  renderSceneSidebar();
  saveState();
  closePicker();
}

// ── Scenemøde custom-text editor ──────────────────────────
function openScenemodeTextEditor(si, ri) {
  pickerSlot = si;
  pickerRoom = ri;
  pickerMode = 'edit-scenemode';
  const cell = state.grid[si][ri];
  document.getElementById('picker-title').textContent = 'Rediger (' + ((cell && cell.customName) || 'Scenemøde') + ')';
  _updatePickerFooter();
  document.getElementById('picker-overlay').style.display = 'flex';
  renderScenemodeTextEditor();
}

function renderScenemodeTextEditor() {
  const container = document.getElementById('picker-list');
  container.innerHTML = '';
  const cell = state.grid[pickerSlot][pickerRoom];

  const nameWrap = document.createElement('label');
  nameWrap.className = 'field-label picker-text-editor';
  nameWrap.appendChild(document.createTextNode('Navn'));

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.id = 'scenemode-name-input';
  nameInput.placeholder = 'Scenemøde';
  nameInput.value = (cell && cell.customName) || '';
  nameWrap.appendChild(nameInput);

  container.appendChild(nameWrap);

  const wrap = document.createElement('label');
  wrap.className = 'field-label picker-text-editor';
  wrap.appendChild(document.createTextNode('Personer'));

  const input = document.createElement('input');
  input.type = 'text';
  input.id = 'scenemode-text-input';
  input.placeholder = 'Alle';
  input.value = (cell && cell.customText) || '';
  wrap.appendChild(input);

  container.appendChild(wrap);
  nameInput.focus();
}

function confirmScenemodeTextEditor() {
  if (pickerSlot === null || pickerRoom === null) { closePicker(); return; }
  const cell = state.grid[pickerSlot][pickerRoom];
  if (!cell) { closePicker(); return; }
  const nameInput = document.getElementById('scenemode-name-input');
  const nameVal = nameInput ? nameInput.value.trim() : '';
  if (nameVal) cell.customName = nameVal; else delete cell.customName;
  const input = document.getElementById('scenemode-text-input');
  const val = input ? input.value.trim() : '';
  if (val) cell.customText = val; else delete cell.customText;
  renderGrid();
  renderSceneSidebar();
  saveState();
  closePicker();
}

// ── Per-slot time editor ──────────────────────────────────
// A manual override of one row's own start/end — no ripple to neighboring
// slots (each slot carries its own independent startMinutes/endMinutes) —
// plus, from the same modal, merging this slot into a neighbor or
// splitting it into two.
let slotTimeStartField = null;
let slotTimeEndField = null;
// Sub-state of pickerMode 'edit-slot-time': 'edit' shows the single
// Start/Slut row above; 'split' (entered via the "Split" button) replaces
// it with two independently-editable rows, one per resulting slot —
// slotSplitFields holds their fields, slotSplitDefaults the minute values
// each was seeded with (fallback for a field left blank on confirm, same
// convention as the plain edit row below).
let slotTimeMode = 'edit';
let slotSplitFields = null;
let slotSplitDefaults = null;

function openSlotTimeEditor(si) {
  pickerSlot = si;
  pickerRoom = null;
  pickerMode = 'edit-slot-time';
  slotTimeMode = 'edit';
  slotSplitFields = null;
  slotSplitDefaults = null;
  document.getElementById('picker-title').textContent = 'Rediger tidspunkt';
  _updatePickerFooter();
  document.getElementById('picker-overlay').style.display = 'flex';
  renderSlotTimeEditor();
}

// A sensible starting split point: the midpoint rounded to the nearest 5
// minutes, clamped so both halves are at least 1 minute — purely a
// starting point, every field stays freely editable afterward.
function defaultSplitMid(start, end) {
  let mid = Math.round((start + end) / 2 / 5) * 5;
  return Math.max(start + 1, Math.min(end - 1, mid));
}

function renderSlotTimeEditor() {
  const container = document.getElementById('picker-list');
  container.innerHTML = '';
  // getSlotRange (not slot.startMinutes/endMinutes directly) so a slot
  // restored from a pre-endMinutes localStorage snapshot still shows a real
  // time here instead of NaN:NaN — it falls back to deriving the end from
  // the next slot's start / the segment length.
  const range = getSlotRange(pickerSlot);

  // Merge/split action row — hidden once already in split mode (further
  // merging/splitting before the in-progress split is confirmed would be
  // ambiguous), replaced there by a "back to editing" link instead.
  if (slotTimeMode === 'edit') {
    const actions = document.createElement('div');
    actions.className = 'sched-slot-actions';

    const mergeUpBtn = document.createElement('button');
    mergeUpBtn.type = 'button';
    mergeUpBtn.className = 'btn-secondary';
    mergeUpBtn.textContent = 'Flet (op)';
    const canMergeUp = pickerSlot > 0 && canMergeSlots(pickerSlot - 1);
    if (canMergeUp) {
      mergeUpBtn.onclick = () => { mergeSlots(pickerSlot - 1); closePicker(); };
    } else {
      mergeUpBtn.disabled = true;
      mergeUpBtn.title = pickerSlot === 0
        ? 'Der er intet tidsrum før dette.'
        : 'Kan ikke sammenlægges, da mindst ét lokale har en scene i begge tidsrum.';
    }
    actions.appendChild(mergeUpBtn);

    const splitBtn = document.createElement('button');
    splitBtn.type = 'button';
    splitBtn.className = 'btn-secondary';
    splitBtn.textContent = 'Split';
    splitBtn.onclick = () => {
      slotTimeMode = 'split';
      const mid = defaultSplitMid(range.start, range.end);
      slotSplitDefaults = [
        { start: range.start, end: mid },
        { start: mid, end: range.end },
      ];
      _updatePickerFooter();
      renderSlotTimeEditor();
    };
    actions.appendChild(splitBtn);

    const mergeDownBtn = document.createElement('button');
    mergeDownBtn.type = 'button';
    mergeDownBtn.className = 'btn-secondary';
    mergeDownBtn.textContent = 'Flet (ned)';
    const canMergeDown = pickerSlot < state.slots.length - 1 && canMergeSlots(pickerSlot);
    if (canMergeDown) {
      mergeDownBtn.onclick = () => { mergeSlots(pickerSlot); closePicker(); };
    } else {
      mergeDownBtn.disabled = true;
      mergeDownBtn.title = pickerSlot === state.slots.length - 1
        ? 'Der er intet tidsrum efter dette.'
        : 'Kan ikke sammenlægges, da mindst ét lokale har en scene i begge tidsrum.';
    }
    actions.appendChild(mergeDownBtn);

    container.appendChild(actions);
  }

  if (slotTimeMode === 'split') {
    const back = document.createElement('div');
    back.className = 'picker-back';
    back.textContent = '← Annuller opdeling';
    back.onclick = () => {
      slotTimeMode = 'edit';
      slotSplitFields = null;
      slotSplitDefaults = null;
      _updatePickerFooter();
      renderSlotTimeEditor();
    };
    container.appendChild(back);

    slotSplitFields = slotSplitDefaults.map((defaults, i) => {
      const label = document.createElement('div');
      label.className = 'picker-act-label';
      label.textContent = 'Nyt tidsrum ' + (i + 1);
      container.appendChild(label);

      const row = document.createElement('div');
      row.className = 'picker-text-editor-row';

      const startWrap = document.createElement('label');
      startWrap.className = 'field-label picker-text-editor';
      startWrap.appendChild(document.createTextNode('Start'));
      const startField = schedCreateTimeField(minutesToTime(defaults.start));
      startWrap.appendChild(startField);
      row.appendChild(startWrap);

      const endWrap = document.createElement('label');
      endWrap.className = 'field-label picker-text-editor';
      endWrap.appendChild(document.createTextNode('Slut'));
      const endField = schedCreateTimeField(minutesToTime(defaults.end));
      endWrap.appendChild(endField);
      row.appendChild(endWrap);

      container.appendChild(row);
      return { startField, endField };
    });
    return;
  }

  const row = document.createElement('div');
  row.className = 'picker-text-editor-row';

  const startWrap = document.createElement('label');
  startWrap.className = 'field-label picker-text-editor';
  startWrap.appendChild(document.createTextNode('Start'));
  slotTimeStartField = schedCreateTimeField(minutesToTime(range.start));
  startWrap.appendChild(slotTimeStartField);
  row.appendChild(startWrap);

  const endWrap = document.createElement('label');
  endWrap.className = 'field-label picker-text-editor';
  endWrap.appendChild(document.createTextNode('Slut'));
  slotTimeEndField = schedCreateTimeField(minutesToTime(range.end));
  endWrap.appendChild(slotTimeEndField);
  row.appendChild(endWrap);

  container.appendChild(row);
}

function confirmSlotTimeEditor() {
  if (slotTimeMode === 'split') {
    if (!slotSplitFields) { closePicker(); return; }
    const [a, b] = slotSplitFields;
    const [defA, defB] = slotSplitDefaults;
    const startA = timeToMinutes(a.startField.value || minutesToTime(defA.start));
    const endA   = timeToMinutes(a.endField.value   || minutesToTime(defA.end));
    const startB = timeToMinutes(b.startField.value || minutesToTime(defB.start));
    const endB   = timeToMinutes(b.endField.value   || minutesToTime(defB.end));
    if (endA <= startA || endB <= startB) { alert('Sluttidspunktet skal være efter starttidspunktet.'); return; }
    if (startB < endA) { alert('Det andet tidsrum skal starte efter det første slutter.'); return; }
    splitSlot(pickerSlot, startA, endA, startB, endB);
    closePicker();
    return;
  }

  const slot = state.slots[pickerSlot];
  if (!slot || !slotTimeStartField || !slotTimeEndField) { closePicker(); return; }
  const range = getSlotRange(pickerSlot);
  const newStart = timeToMinutes(slotTimeStartField.value || minutesToTime(range.start));
  const newEnd   = timeToMinutes(slotTimeEndField.value || minutesToTime(range.end));
  if (newEnd <= newStart) { alert('Sluttidspunktet skal være efter starttidspunktet.'); return; }
  slot.startMinutes = newStart;
  slot.endMinutes = newEnd;
  slot.label = minutesToTime(newStart) + '-' + minutesToTime(newEnd);
  renderGrid();
  saveState();
  closePicker();
}

function _emptyRoomCount(si) {
  return state.rooms.reduce((n, _, ri) => n + (state.grid[si][ri] ? 0 : 1), 0);
}

function _updatePickerFooter() {
  const modal = document.querySelector('#picker-overlay .picker-modal');
  if (modal) modal.classList.toggle('picker-modal-fixed-height',
    pickerMode !== 'edit-scenemode' && pickerMode !== 'edit-slot-time');
  if (modal) modal.classList.toggle('picker-modal-narrow', pickerMode === 'edit-slot-time');

  const confirmBtn = document.getElementById('picker-confirm');
  confirmBtn.textContent = (pickerMode === 'edit-cell' || pickerMode === 'edit-scenemode' || pickerMode === 'edit-slot-time') ? 'Opdater' : 'Placer';
  if (pickerMode === 'rekvisitten') {
    confirmBtn.disabled = rekvisittenCastSelected.size === 0;
    return;
  }
  if (pickerMode === 'edit-cell') {
    confirmBtn.disabled = cellEditCastSelected.size === 0;
    return;
  }
  if (pickerMode === 'edit-scenemode') {
    confirmBtn.disabled = false; // blank input is valid — falls back to "Alle"
    return;
  }
  if (pickerMode === 'edit-slot-time') {
    confirmBtn.disabled = false;
    confirmBtn.textContent = slotTimeMode === 'split' ? 'Opdel' : 'Opdater';
    return;
  }
  confirmBtn.disabled = pickerSelected.size === 0;
}

// Returns conflicting cast member names for sceneId at slot si, also
// counting any other scenes already selected in the picker. Only checks
// names actually "written down" for each side — filteredCastNames() for the
// candidate scene and for other not-yet-placed picker selections (neither
// has a customCast yet), getCellCastNames() (customCast-aware) for cells
// already on the grid — so an unshown Statist/Ninja never trips a false
// overlap, but one explicitly added via the cell editor does.
function getPickerConflictNames(si, sceneId) {
  const scene = getSceneById(sceneId);
  const candidateNames = filteredCastNames(scene);
  if (!candidateNames.length) return [];

  const occupiedCast = new Set();
  // Cast already in grid cells at this slot — a crossed-out member of a
  // placed cell is exempted, same as everywhere else: crossing out frees
  // them up, so a different scene containing them shouldn't be flagged.
  for (let ri = 0; ri < state.rooms.length; ri++) {
    const cell = schedCellAt(si, ri);
    if (!cell) continue;
    getCellCastNames(cell).filter(n => !isPersonCrossedOutAtCell(n, cell)).forEach(n => occupiedCast.add(n));
  }
  // Cast from other currently-selected scenes in the picker. Other parts of
  // the same scene don't count: picked together they merge into one cell.
  const siblings = new Set(schedPartSiblingIds(scene));
  for (const selId of pickerSelected) {
    if (selId === sceneId || siblings.has(selId)) continue;
    filteredCastNames(getSceneById(selId)).forEach(n => occupiedCast.add(n));
  }

  return candidateNames.filter(n => !isPersonAbsentAtSlot(n, si) && occupiedCast.has(n) && !schedIsPlaceholderName(n));
}

// Cast members of `sceneId` who are absent during slot `si`'s time window —
// same filteredCastNames() basis as getPickerConflictNames above, so a
// Statist/Ninja not actually on the schedule doesn't show a false absence
// tag either. Purely advisory — never affects selectability.
function getPickerAbsentNames(si, sceneId) {
  return filteredCastNames(getSceneById(sceneId)).filter(n => isPersonAbsentAtSlot(n, si));
}

// Selected parts of the same scene collapse into one room at confirm time
// (see collapseScenePartGroups), so they count as 1 toward the room cap.
function _pickerSelectedRoomCount() {
  const scenes = new Set();
  for (const id of pickerSelected) {
    const scene = getSceneById(id);
    scenes.add(scene && scene.baseId ? scene.baseId : id);
  }
  return scenes.size;
}

function buildPickerSceneItem(scene, placedCounts) {
  // Custom scenes (Scenemøde, Rekvisitten) can be used in multiple slots per
  // day. A repeat-flagged scene (Stjerneark's Dobbeltsegment) similarly
  // wants a second placement that day — see sceneMaxPlacements() — so it
  // only dims once it's actually been placed twice, not after the first.
  const isPlaced = !scene.custom && isSceneFullyPlaced(scene, placedCounts);
  const isSelected = pickerSelected.has(scene.id);
  const conflictNames = pickerSlot !== null
    ? getPickerConflictNames(pickerSlot, scene.id)
    : [];
  const hasConflict = conflictNames.length > 0;
  const absentNames = pickerSlot !== null
    ? getPickerAbsentNames(pickerSlot, scene.id)
    : [];
  const hasAbsent = absentNames.length > 0;

  // Selecting a part either consumes a new room, or (if another part of the
  // same scene is already selected) merges into that placement and
  // consumes none, so it must never be blocked by the room cap then.
  const wouldMerge = !isSelected && schedPartSiblingIds(scene).some(id => pickerSelected.has(id));
  // Sang/Dans/Band sit in their own narrow columns: just the label.
  const isSidePart = !!scene.partLabel;
  const max = pickerSlot !== null ? _emptyRoomCount(pickerSlot) : 0;
  // Disable selecting more once we've hit the room cap (unless already selected)
  const atCap = !isSelected && !wouldMerge && _pickerSelectedRoomCount() >= max;

  let cls = 'picker-item';
  if (isSidePart) cls += ' picker-item-part';
  if (isSelected) cls += ' picker-selected';
  if (isPlaced)   cls += ' picker-placed';
  if (atCap)      cls += ' picker-at-cap';

  const item = document.createElement('div');
  item.className = cls;

  item.appendChild(schedPriorityBadge(scene.priority));

  // Name + inline conflict tags, on one line that never wraps: a long title
  // is cut short with "…" so the O/F tags still fit (full name on hover).
  const nameSpan = document.createElement('span');
  nameSpan.className = 'picker-item-name';
  const line = document.createElement('span');
  line.className = 'picker-item-line';
  const text = document.createElement('span');
  text.className = 'picker-item-text';
  text.textContent = isSidePart ? scene.partLabel : scene.name + (isPlaced ? ' (placeret)' : '');
  item.title = scene.name + (isPlaced ? ' (placeret)' : '');
  line.appendChild(text);
  if (hasConflict) {
    const tag = document.createElement('span');
    tag.className = 'picker-conflict-tag';
    tag.textContent = 'O';
    line.appendChild(tag);
  }
  if (hasAbsent) {
    const absentTag = document.createElement('span');
    absentTag.className = 'picker-absent-tag';
    absentTag.textContent = 'F';
    line.appendChild(absentTag);
  }
  nameSpan.appendChild(line);
  // If selected AND has conflict, show the names below
  if (isSelected && hasConflict) {
    const conflictEl = document.createElement('div');
    conflictEl.className = 'picker-conflict-names';
    conflictEl.textContent = conflictNames.join(', ');
    nameSpan.appendChild(conflictEl);
  }
  if (isSelected && hasAbsent) {
    const absentEl = document.createElement('div');
    absentEl.className = 'picker-absent-names';
    absentEl.textContent = absentNames.join(', ');
    nameSpan.appendChild(absentEl);
  }

  item.appendChild(nameSpan);

  // Repeat tag (Stjerneark's Dobbeltsegment) — sits at the far right of the
  // row itself, not glued onto the name like the O/F tags above, since it's
  // a property of the scene rather than of this particular slot/visit.
  if (scene.repeat && !isSidePart) {
    const repeatTag = document.createElement('span');
    repeatTag.className = 'picker-repeat-tag';
    repeatTag.textContent = '↻';
    repeatTag.title = 'Skal øves igen dagen efter';
    item.appendChild(repeatTag);
  }

  if (scene.id === REKVISITTEN_ID) {
    item.onclick = () => openRekvisittenCastPicker();
  } else if (!atCap) {
    item.onclick = () => {
      if (pickerSelected.has(scene.id)) {
        pickerSelected.delete(scene.id);
      } else {
        pickerSelected.add(scene.id);
      }
      _updatePickerFooter();
      renderPickerList();
    };
  }

  return item;
}

function buildLegendItem(tagClass, tagText, label) {
  const item = document.createElement('span');
  item.className = 'picker-legend-item';
  const tag = document.createElement('span');
  tag.className = tagClass;
  tag.textContent = tagText;
  item.appendChild(tag);
  item.appendChild(document.createTextNode(label));
  return item;
}

function renderPickerList() {
  const placedCounts = getPlacedSceneCounts();
  const container = document.getElementById('picker-list');
  container.innerHTML = '';

  const byAct = {};
  for (const scene of state.scenes) {
    if (!byAct[scene.actLabel]) byAct[scene.actLabel] = [];
    byAct[scene.actLabel].push(scene);
  }

  const legend = document.createElement('div');
  legend.className = 'picker-legend';
  legend.appendChild(buildLegendItem('picker-conflict-tag', 'O', ': Overlap'));
  legend.appendChild(buildLegendItem('picker-absent-tag', 'F', ': Fravær'));
  container.appendChild(legend);
  if (schedManusHidden) container.appendChild(schedManusHiddenNote());

  for (const [actLabel, scenes] of Object.entries(byAct)) {
    const header = document.createElement('div');
    header.className = 'picker-act-label';
    header.textContent = actLabel;
    container.appendChild(header);

    // A scene's parts (adjacent, per applyScenePartSplits) share one row:
    // the title (Skuespil) in the wide first column, then Sang, Dans and
    // Band each in its own column, an empty cell where the scene has none.
    for (let i = 0; i < scenes.length; i++) {
      const scene = scenes[i];
      if (!scene.partIds) {
        container.appendChild(buildPickerSceneItem(scene, placedCounts));
        continue;
      }
      const parts = scenes.slice(i, i + scene.partIds.length);
      i += parts.length - 1;
      const row = document.createElement('div');
      row.className = 'picker-scene-row';
      for (const p of SCHED_PARTS) {
        const part = parts.find(x => x.partKey === p.key);
        row.appendChild(part ? buildPickerSceneItem(part, placedCounts) : document.createElement('span'));
      }
      container.appendChild(row);
    }
  }
}

// ── Helpers ───────────────────────────────────────────────
function getSceneById(id) {
  return state.allScenes.find(s => s.id === id) || null;
}

// How many times each scene id currently sits on the grid — a plain
// presence Set isn't enough once a repeat-flagged scene is allowed to be
// placed twice (see sceneMaxPlacements()/isSceneFullyPlaced() below), since
// "placed once" and "placed twice" need to read as different states.
function getPlacedSceneCounts() {
  const counts = new Map();
  const bump = id => counts.set(id, (counts.get(id) || 0) + 1);
  // Every row a stretched placement covers counts (by decision), so a
  // repeat scene stretched over two rows reads as placed twice.
  state.grid.forEach((row, si) => {
    row.forEach((_, ri) => {
      const cell = schedCellAt(si, ri);
      if (cell) schedCellSceneIds(cell).forEach(bump);
    });
  });
  return counts;
}

// A repeat-flagged scene (Stjerneark's Dobbeltsegment) genuinely wants a
// second placement that day, so it takes two placements — not one — before
// it dims as "already placed" in the sidebar/picker.
function sceneMaxPlacements(scene) {
  return scene.repeat ? 2 : 1;
}

function isSceneFullyPlaced(scene, placedCounts) {
  return (placedCounts.get(scene.id) || 0) >= sceneMaxPlacements(scene);
}

function escHtml(str) {
  return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Undo / redo ───────────────────────────────────────────
// Every mutation already funnels through saveState(), so undo is a stack of
// whole-state snapshots taken there: saveState() compares the new state to
// the last recorded one and, if it changed, pushes the old one. Undo/redo
// swap snapshots and re-render (then saveState() persists the result, which
// records nothing since it matches). Kept in memory only — a reload starts
// a fresh history. The day-setup fields are part of a snapshot, so undoing
// a "Byg øveplan" also puts its times and room list back.
// Ctrl/Cmd+Z (redo: Ctrl/Cmd+Shift+Z or Ctrl+Y) works outside text fields
// and modals — inside a field the browser's own text undo wins.
const SCHED_UNDO_LIMIT = 20;
const schedUndoStack = [];
const schedRedoStack = [];
let schedUndoCurrent = null; // JSON of the last recorded state
let schedUndoApplying = false;

function schedUndoSnapshot() {
  return JSON.stringify({
    rooms: state.rooms,
    slots: state.slots,
    slotsConfig: state.slotsConfig,
    grid: state.grid,
    absentees: state.absentees,
    title: state.title,
    fields: {
      startTime: document.getElementById('input-start').value,
      endTime: document.getElementById('input-end').value,
      segmentMinutes: document.getElementById('input-segment').value,
      gapMinutes: document.getElementById('input-gap').value,
      roomsRaw: document.getElementById('input-rooms').value,
    },
  });
}

function schedUndoReset() {
  schedUndoStack.length = 0;
  schedRedoStack.length = 0;
  schedUndoCurrent = schedUndoSnapshot();
}

function schedUndoRecord() {
  if (schedUndoApplying || schedUndoCurrent === null) return;
  const next = schedUndoSnapshot();
  if (next === schedUndoCurrent) return;
  schedUndoStack.push(schedUndoCurrent);
  if (schedUndoStack.length > SCHED_UNDO_LIMIT) schedUndoStack.shift();
  schedRedoStack.length = 0;
  schedUndoCurrent = next;
}

function schedUndo() { schedUndoStep(schedUndoStack, schedRedoStack); }
function schedRedo() { schedUndoStep(schedRedoStack, schedUndoStack); }

function schedUndoStep(from, to) {
  if (!from.length) return;
  // Anything typed into the setup fields since the last save counts as the
  // current state, so redo can bring it back.
  to.push(schedUndoSnapshot());
  schedUndoCurrent = from.pop();
  schedApplyUndoSnapshot(schedUndoCurrent);
}

function schedApplyUndoSnapshot(json) {
  const snap = JSON.parse(json);
  state.rooms = snap.rooms;
  state.slots = snap.slots;
  state.slotsConfig = snap.slotsConfig;
  state.grid = snap.grid;
  state.absentees = snap.absentees;
  state.title = snap.title;
  document.getElementById('input-start').value = snap.fields.startTime;
  document.getElementById('input-end').value = snap.fields.endTime;
  document.getElementById('input-segment').value = snap.fields.segmentMinutes;
  document.getElementById('input-gap').value = snap.fields.gapMinutes;
  document.getElementById('input-rooms').value = snap.fields.roomsRaw;
  renderAbsentList();

  const hasGrid = state.rooms.length > 0 && state.grid.length > 0;
  document.getElementById('sched-empty-state').style.display = hasGrid ? 'none' : '';
  document.getElementById('sched-grid-container').style.display = hasGrid ? 'block' : 'none';
  document.getElementById('scene-sidebar').style.display = hasGrid ? 'block' : 'none';
  if (hasGrid) {
    if (!state.scenes.length) {
      state.scenes = state.allScenes.filter(s => s.schedulable).map(s => ({ ...s }));
    }
    document.getElementById('sched-grid-title').textContent = state.title;
    renderGrid();
    renderSceneSidebar();
  }
  schedUndoApplying = true;
  try { saveState(); } finally { schedUndoApplying = false; }
}

function schedIsTextTarget(t) {
  return !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

function schedAnyOverlayOpen() {
  return Array.from(document.querySelectorAll('.picker-overlay, .login-overlay, .site-field-pop'))
    .some(o => getComputedStyle(o).display !== 'none');
}

function schedHandleUndoKey(e) {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = e.key.toLowerCase();
  const isUndo = key === 'z' && !e.shiftKey;
  const isRedo = (key === 'z' && e.shiftKey) || (key === 'y' && e.ctrlKey && !e.metaKey);
  if (!isUndo && !isRedo) return;
  if (schedIsTextTarget(e.target) || schedAnyOverlayOpen()) return;
  e.preventDefault();
  if (isUndo) schedUndo(); else schedRedo();
}

// ── Persist state ─────────────────────────────────────────
function saveState() {
  try {
    const snapshot = {
      rooms: state.rooms,
      slots: state.slots,
      absentees: state.absentees,
      grid: state.grid,
      startTime: document.getElementById('input-start').value,
      endTime: document.getElementById('input-end').value,
      segmentMinutes: document.getElementById('input-segment').value,
      gapMinutes: document.getElementById('input-gap').value,
      roomsRaw: document.getElementById('input-rooms').value,
      title: state.title,
    };
    localStorage.setItem('matrevy-schedule', JSON.stringify(snapshot));
  } catch(e) { /* storage full or unavailable */ }
  schedUndoRecord();
}

async function restoreState() {
  try {
    await restoreStateInner();
  } finally {
    schedUndoReset();
  }
}

async function restoreStateInner() {
  try {
    const raw = localStorage.getItem('matrevy-schedule');
    if (!raw) return;
    const snap = JSON.parse(raw);
    // Restore form fields
    if (snap.startTime) document.getElementById('input-start').value   = snap.startTime;
    if (snap.endTime)   document.getElementById('input-end').value     = snap.endTime;
    if (snap.segmentMinutes) document.getElementById('input-segment').value = snap.segmentMinutes;
    if (snap.gapMinutes !== undefined) document.getElementById('input-gap').value = snap.gapMinutes;
    if (snap.roomsRaw)  document.getElementById('input-rooms').value   = snap.roomsRaw;

    // Absentees and the title are independent of whether a grid has ever
    // been built.
    state.absentees = snap.absentees || [];
    renderAbsentList();
    state.title = snap.title || 'MatRevy Øveplan';

    // Restore grid state
    if (snap.rooms && snap.rooms.length && snap.slots && snap.grid) {
      await loadScenes();
      state.rooms    = snap.rooms;
      state.slots    = snap.slots;
      state.grid     = snap.grid;
      state.scenes   = state.allScenes
        .filter(s => s.schedulable)
        .map(s => ({ ...s }));
      // Re-seed slotsConfig from the just-restored fields so a same-config
      // "Byg øveplan" click after reload still preserves manual slot edits
      // (see buildGrid's configChanged check) instead of always regenerating.
      state.slotsConfig = {
        startTime: document.getElementById('input-start').value,
        endTime: document.getElementById('input-end').value,
        segmentMinutes: parseInt(document.getElementById('input-segment').value, 10) || 30,
        gapMinutes: parseInt(document.getElementById('input-gap').value, 10) || 0,
      };

      document.getElementById('sched-grid-title').textContent = state.title;
      document.getElementById('sched-empty-state').style.display = 'none';
      document.getElementById('sched-grid-container').style.display = 'block';
      document.getElementById('scene-sidebar').style.display = 'block';

      renderGrid();
      renderSceneSidebar();
    }
  } catch(e) { /* ignore corrupt state */ }
}
