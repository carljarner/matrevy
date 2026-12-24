/* =========================================================
   Matematikrevyen – the Ninjaplan's stage drawing (ninjas.html)

   The stage seen from above, the audience at the bottom: a trapezoid with
   the three side curtains on its right side, as on the old paper plan. On
   it stand boxes, circles, arrows, text and freehand strokes.

   Two entry points, both used by ninjaplan.js:
   - ninjasStageSvg(objects, numbers): the drawing as an <svg>.
   - ninjasOpenStageEditor({...}): the modal that edits it.

   An object's shape is described at ninjas_stage_object() in
   update-data.php. A box, circle or text can point at rows of the scene's
   Rekvisit ind (itemIds) and then shows their numbers, so the drawing
   follows when the list is reordered.
   ========================================================= */

'use strict';

const NINJA_STAGE_NS = 'http://www.w3.org/2000/svg';
const NINJA_STAGE_W = 490;
const NINJA_STAGE_H = 200;

// line = strokes, arrows, text and a shape's outline; fill = a shape's inside.
// Mirrors ninjas_stage_colors() in update-data.php.
const NINJA_STAGE_COLORS = [
  { key: 'black', label: 'Sort', line: '#222222', fill: '#ffffff' },
  { key: 'grey', label: 'Grå', line: '#6b6b6b', fill: '#dcdcdc' },
  { key: 'blue', label: 'Blå', line: '#2f5f95', fill: '#cfe2f3' },
  { key: 'green', label: 'Grøn', line: '#2e6b34', fill: '#cfe8cf' },
  { key: 'yellow', label: 'Gul', line: '#8a6d00', fill: '#ffe69a' },
  { key: 'red', label: 'Rød', line: '#a5311f', fill: '#f6cfc8' },
  { key: 'brown', label: 'Brun', line: '#6b4a1f', fill: '#dcc3a0' },
];

function ninjaStageColor(key) {
  return NINJA_STAGE_COLORS.find((c) => c.key === key) || NINJA_STAGE_COLORS[0];
}

function ninjaStageEl(tag, attrs) {
  const node = document.createElementNS(NINJA_STAGE_NS, tag);
  for (const [name, value] of Object.entries(attrs || {})) node.setAttribute(name, value);
  return node;
}

// ── Drawing ──────────────────────────────────────────────────
function ninjaStageBackdrop() {
  const g = ninjaStageEl('g', { fill: 'none', stroke: '#222222', 'stroke-width': 1.3, 'stroke-linecap': 'round' });
  g.appendChild(ninjaStageEl('path', { d: 'M22 178H466L335 43H154Z', fill: '#ffffff', 'stroke-linejoin': 'round' }));
  for (const [x, y] of [[356, 66], [390, 101], [429, 141]]) {
    g.appendChild(ninjaStageEl('path', { d: `M${x - 12} ${y + 12}L${x + 12} ${y - 12}` }));
  }
  return g;
}

// "1", "3+2+4", "1 Bord". numbers: row id → its number in Rekvisit ind.
function ninjaStageLabel(object, numbers) {
  const shown = (object.itemIds || []).map((id) => numbers.get(id)).filter(Boolean).sort((a, b) => a - b);
  return [shown.join('+'), object.text || ''].filter(Boolean).join(' ');
}

// The label split over 1 to 3 lines, whichever lets the text be largest.
// Numbers can be big; names stop at a size that looks even across figures.
function ninjaStageFitText(text, w, h) {
  const words = text.split(/\s+/);
  let best = { size: 0, lines: [text] };
  for (let count = 1; count <= Math.min(3, words.length); count++) {
    const lines = [];
    const target = text.length / count;
    let line = '';
    for (const word of words) {
      if (line && lines.length < count - 1 && line.length + word.length / 2 > target) { lines.push(line); line = word; }
      else line = line ? `${line} ${word}` : word;
    }
    lines.push(line);
    const longest = Math.max(...lines.map((l) => l.length));
    const size = Math.min(text.length > 4 ? 10 : 15, (h * 0.86) / (lines.length * 1.12), (w * 0.9) / (longest * 0.54));
    if (size > best.size) best = { size, lines };
  }
  return { size: Math.max(best.size, 5.5), lines: best.lines };
}

function ninjaStageObjectEl(object, numbers) {
  const color = ninjaStageColor(object.color);
  if (object.type === 'pen' || object.type === 'arrow') {
    const p = object.points;
    const g = ninjaStageEl('g', { fill: 'none', stroke: color.line, 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    if (object.type === 'arrow') {
      const angle = Math.atan2(p[3] - p[1], p[2] - p[0]);
      const head = (side) => `${p[2] - 9 * Math.cos(angle + side)} ${p[3] - 9 * Math.sin(angle + side)}`;
      g.appendChild(ninjaStageEl('path', { d: `M${p[0]} ${p[1]}L${p[2]} ${p[3]}M${head(0.45)}L${p[2]} ${p[3]}L${head(-0.45)}` }));
      return g;
    }
    let d = `M${p[0]} ${p[1]}`;
    for (let i = 2; i < p.length; i += 2) d += `L${p[i]} ${p[i + 1]}`;
    g.appendChild(ninjaStageEl('path', { d }));
    return g;
  }

  const g = ninjaStageEl('g', { transform: `translate(${object.x} ${object.y}) rotate(${object.rot || 0})` });
  const label = ninjaStageLabel(object, numbers);
  let fit;
  if (object.type === 'text') {
    fit = { size: object.h, lines: [label] };
  } else {
    const look = { fill: color.fill, stroke: color.line, 'stroke-width': 1 };
    g.appendChild(object.type === 'circle'
      ? ninjaStageEl('ellipse', { rx: object.w / 2, ry: object.h / 2, ...look })
      : ninjaStageEl('rect', { x: -object.w / 2, y: -object.h / 2, width: object.w, height: object.h, ...look }));
    if (!label) return g;
    const inner = object.type === 'circle' ? 0.8 : 1; // the text stays inside the round edge
    fit = ninjaStageFitText(label, object.w * inner, object.h * inner);
  }
  const text = ninjaStageEl('text', {
    'text-anchor': 'middle', 'font-size': fit.size.toFixed(1), 'font-family': 'Helvetica, Arial, sans-serif',
    fill: object.type === 'text' ? color.line : '#222222',
  });
  const lineHeight = fit.size * 1.12;
  fit.lines.forEach((line, i) => {
    const span = ninjaStageEl('tspan', { x: 0, y: (i - (fit.lines.length - 1) / 2) * lineHeight + fit.size * 0.35 });
    span.textContent = line;
    text.appendChild(span);
  });
  g.appendChild(text);
  return g;
}

function ninjasStageSvg(objects, numbers) {
  const svg = ninjaStageEl('svg', { viewBox: `0 0 ${NINJA_STAGE_W} ${NINJA_STAGE_H}`, class: 'ninja-stage' });
  svg.appendChild(ninjaStageBackdrop());
  for (const object of objects) svg.appendChild(ninjaStageObjectEl(object, numbers));
  return svg;
}

// ── Geometry ─────────────────────────────────────────────────
const ninjaStageRound = (v) => Math.round(v * 10) / 10;
const ninjaStageClamp = (v, min, max) => Math.min(max, Math.max(min, v));

function ninjaStageTurn(x, y, degrees) {
  const a = (degrees * Math.PI) / 180;
  return { x: x * Math.cos(a) - y * Math.sin(a), y: x * Math.sin(a) + y * Math.cos(a) };
}

// A text has no box of its own; this is about how wide it is drawn.
function ninjaStageSize(object, numbers) {
  if (object.type !== 'text') return { w: object.w, h: object.h };
  return { w: Math.max(10, ninjaStageLabel(object, numbers).length * object.h * 0.55), h: object.h * 1.2 };
}

function ninjaStageBounds(object, numbers) {
  if (object.points) {
    const xs = object.points.filter((v, i) => i % 2 === 0);
    const ys = object.points.filter((v, i) => i % 2 === 1);
    return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  }
  const { w, h } = ninjaStageSize(object, numbers);
  const corners = [[-w, -h], [w, -h], [w, h], [-w, h]].map(([x, y]) => ninjaStageTurn(x / 2, y / 2, object.rot || 0));
  const xs = corners.map((c) => object.x + c.x);
  const ys = corners.map((c) => object.y + c.y);
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

// Moved by dx, dy, but never so far that it can't be grabbed again.
function ninjaStageMoved(object, dx, dy, numbers) {
  const b = ninjaStageBounds(object, numbers);
  dx = ninjaStageClamp(dx, 8 - b.right, NINJA_STAGE_W - 8 - b.left);
  dy = ninjaStageClamp(dy, 8 - b.bottom, NINJA_STAGE_H - 8 - b.top);
  if (object.points) {
    return { ...object, points: object.points.map((v, i) => ninjaStageRound(v + (i % 2 ? dy : dx))) };
  }
  return { ...object, x: ninjaStageRound(object.x + dx), y: ninjaStageRound(object.y + dy) };
}

// Drops the points of a freehand stroke that a straight line already covers
// (Ramer-Douglas-Peucker), so a drawing stays small in the file.
function ninjaStageSimplify(points, tolerance = 0.7) {
  const n = points.length / 2;
  if (n < 3) return points;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = points[a * 2];
    const ay = points[a * 2 + 1];
    const dx = points[b * 2] - ax;
    const dy = points[b * 2 + 1] - ay;
    const length = Math.hypot(dx, dy);
    let far = -1;
    let farDist = tolerance;
    for (let i = a + 1; i < b; i++) {
      const px = points[i * 2] - ax;
      const py = points[i * 2 + 1] - ay;
      const dist = length ? Math.abs(px * dy - py * dx) / length : Math.hypot(px, py);
      if (dist > farDist) { far = i; farDist = dist; }
    }
    if (far !== -1) { keep[far] = 1; stack.push([a, far], [far, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i * 2], points[i * 2 + 1]);
  return out;
}

// ── Editor ───────────────────────────────────────────────────
const NINJA_STAGE_TOOLS = [
  { key: 'select', label: 'Vælg', hint: 'Klik på en figur for at flytte, ændre eller slette den.' },
  { key: 'box', label: 'Kasse', hint: 'Klik på scenen, eller træk en kasse i den størrelse, du vil have.' },
  { key: 'circle', label: 'Cirkel', hint: 'Klik på scenen, eller træk en cirkel i den størrelse, du vil have.' },
  { key: 'arrow', label: 'Pil', hint: 'Træk fra pilens start til dens spids.' },
  { key: 'pen', label: 'Pen', hint: 'Tegn frit på scenen.' },
  { key: 'text', label: 'Tekst', hint: 'Klik der, hvor teksten skal stå.' },
];

// title: the scene. objects: the saved drawing. items: Rekvisit ind's rows
// as [{id, number, name}]. onSave(set, remove) resolves to null, or to a
// message to show ('' = say nothing) while the editor stays open.
function ninjasOpenStageEditor({ title, objects, items, onSave }) {
  const numbers = new Map(items.map((item) => [item.id, item.number]));
  const original = new Map(objects.map((o) => [o.id, JSON.stringify(o)]));
  let list = objects.map((o) => JSON.parse(JSON.stringify(o)));
  let selectedId = null;
  let tool = 'select';
  let color = 'blue';
  let history = []; // earlier versions of `list`, for Fortryd
  let drag = null; // what the pressed pointer is doing
  let nudging = false; // arrow keys in a row are one step in the history

  const changed = () => {
    const ids = new Set(list.map((o) => o.id));
    return {
      set: list.filter((o) => original.get(o.id) !== JSON.stringify(o)),
      remove: [...original.keys()].filter((id) => !ids.has(id)),
    };
  };
  const isChanged = () => { const c = changed(); return c.set.length + c.remove.length > 0; };

  let saving = false;
  const { modal, form, error, actions, close } = siteOpenModalWithClose(title, {
    beforeClose() {
      if (saving || document.querySelector('.site-confirm-modal')) return false;
      if (!isChanged()) return true;
      ninjasConfirm('Luk uden at gemme?', 'Dine ændringer i tegningen går tabt.', 'Luk', async () => { close(); return true; });
      return false;
    },
    onClose() { document.removeEventListener('keydown', onKeydown, true); },
  });
  modal.classList.add('site-modal-xl', 'ninja-stage-modal');

  const selected = () => list.find((o) => o.id === selectedId) || null;
  const remember = () => {
    nudging = false;
    history.push(JSON.stringify(list));
    if (history.length > 100) history.shift();
  };
  const replace = (next) => { list = list.map((o) => (o.id === next.id ? next : o)); };

  // ── Toolbar ──
  const toolbar = el('div', 'ninja-stage-toolbar');
  const tools = el('div', 'site-segmented ninja-stage-tools');
  for (const t of NINJA_STAGE_TOOLS) {
    const btn = el('button', null, t.label);
    btn.type = 'button';
    btn.dataset.tool = t.key;
    btn.addEventListener('click', () => {
      tool = t.key;
      if (tool !== 'select') selectedId = null;
      render();
    });
    tools.appendChild(btn);
  }
  const swatches = el('div', 'ninja-stage-swatches');
  for (const c of NINJA_STAGE_COLORS) {
    const btn = el('button', 'ninja-stage-swatch');
    btn.type = 'button';
    btn.title = c.label;
    btn.setAttribute('aria-label', c.label);
    btn.dataset.color = c.key;
    btn.style.background = c.fill;
    btn.style.borderColor = c.line;
    btn.addEventListener('click', () => {
      color = c.key;
      const object = selected();
      if (object && object.color !== color) { remember(); replace({ ...object, color }); }
      render();
    });
    swatches.appendChild(btn);
  }
  const undo = el('button', 'btn-small', 'Fortryd');
  undo.type = 'button';
  undo.addEventListener('click', undoLast);
  toolbar.append(tools, swatches, undo);

  function undoLast() {
    if (!history.length) return;
    list = JSON.parse(history.pop());
    if (!selected()) selectedId = null;
    nudging = false;
    render();
  }

  // ── The drawing ──
  const hint = el('p', 'site-hint ninja-stage-hint');
  const svg = ninjaStageEl('svg', { viewBox: `0 0 ${NINJA_STAGE_W} ${NINJA_STAGE_H}`, class: 'ninja-stage ninja-stage-editing' });
  svg.setAttribute('role', 'application');
  svg.setAttribute('aria-label', `Tegning af scenen til ${title}`);
  svg.tabIndex = 0;
  svg.appendChild(ninjaStageBackdrop());
  const layer = ninjaStageEl('g');
  const handles = ninjaStageEl('g');
  svg.append(layer, handles);

  // ── Below it: the selected figure, and the scene's props ──
  const panel = el('div', 'ninja-stage-panel');
  const labelInput = el('input');
  labelInput.type = 'text';
  labelInput.maxLength = 120;
  let labelRemembered = false;
  labelInput.addEventListener('focus', () => { labelRemembered = false; });
  labelInput.addEventListener('input', () => {
    const object = selected();
    if (!object) return;
    if (!labelRemembered) { remember(); labelRemembered = true; }
    replace({ ...object, text: labelInput.value });
    renderDrawing();
  });
  labelInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); labelInput.blur(); } });
  const labelField = siteEditField('Tekst', labelInput);
  labelField.classList.add('ninja-stage-label');
  const deleteBtn = el('button', 'btn-small btn-small-danger', 'Slet figur');
  deleteBtn.type = 'button';
  deleteBtn.addEventListener('click', deleteSelected);
  const itemsWrap = el('div', 'ninja-stage-items');
  const itemsTitle = el('span', 'site-hint');
  const itemChips = el('div', 'ninja-stage-chips');
  for (const item of items) {
    const chip = el('button', 'ninja-stage-chip', `${item.number}. ${item.name || 'Uden navn'}`);
    chip.type = 'button';
    chip.dataset.item = item.id;
    chip.addEventListener('click', () => clickItem(item));
    itemChips.appendChild(chip);
  }
  itemsWrap.append(itemsTitle, itemChips);
  panel.append(labelField, deleteBtn);
  form.append(toolbar, hint, svg, panel, itemsWrap);

  const canHaveLabel = (object) => !!object && !object.points;

  // With a figure selected a prop's number is put on or taken off it;
  // otherwise the prop gets a box of its own.
  function clickItem(item) {
    const object = selected();
    remember();
    if (canHaveLabel(object)) {
      const has = object.itemIds.includes(item.id);
      replace({ ...object, itemIds: has ? object.itemIds.filter((id) => id !== item.id) : [...object.itemIds, item.id] });
    } else {
      const next = { id: ninjasNewId(), type: 'box', color, ...freeSpot(44, 22), w: 44, h: 22, rot: 0, text: '', itemIds: [item.id] };
      list.push(next);
      selectedId = next.id;
      tool = 'select';
    }
    render();
  }

  // Somewhere on the stage where nothing stands yet, or else the middle.
  function freeSpot(w, h) {
    const taken = list.map((o) => ninjaStageBounds(o, numbers));
    for (const y of [75, 105, 135, 162]) {
      for (let x = 172 - (y - 75); x <= 318 + (y - 75); x += w + 6) {
        if (taken.every((b) => x + w / 2 < b.left || x - w / 2 > b.right || y + h / 2 < b.top || y - h / 2 > b.bottom)) return { x, y };
      }
    }
    return { x: 245, y: 110 };
  }

  function deleteSelected() {
    if (!selected()) return;
    remember();
    list = list.filter((o) => o.id !== selectedId);
    selectedId = null;
    render();
    svg.focus();
  }

  // ── Rendering ──
  const unitsPerPixel = () => NINJA_STAGE_W / (svg.clientWidth || NINJA_STAGE_W);

  function renderDrawing() {
    layer.replaceChildren();
    for (const object of list) {
      const node = ninjaStageObjectEl(object, numbers);
      // A thin stroke or a small text is hard to hit, so it gets a wider,
      // unseen area around it.
      if (object.points) {
        const hit = node.firstChild.cloneNode();
        hit.setAttribute('stroke', 'transparent');
        hit.setAttribute('stroke-width', Math.max(10, 18 * unitsPerPixel()));
        node.appendChild(hit);
      } else {
        const { w, h } = ninjaStageSize(object, numbers);
        const min = 22 * unitsPerPixel();
        const hw = Math.max(w, min);
        const hh = Math.max(h, min);
        node.appendChild(ninjaStageEl('rect', { x: -hw / 2, y: -hh / 2, width: hw, height: hh, fill: 'transparent' }));
      }
      node.dataset.id = object.id;
      layer.appendChild(node);
    }
    renderHandles();
  }

  function addHandle(kind, x, y) {
    const u = unitsPerPixel();
    const g = ninjaStageEl('g', { class: `ninja-stage-handle ninja-stage-handle-${kind}` });
    g.dataset.handle = kind;
    g.appendChild(ninjaStageEl('circle', { cx: x, cy: y, r: 16 * u, fill: 'transparent' }));
    g.appendChild(ninjaStageEl('circle', { cx: x, cy: y, r: 6 * u, 'stroke-width': 1.5 * u, class: 'ninja-stage-knob' }));
    handles.appendChild(g);
  }

  function renderHandles() {
    handles.replaceChildren();
    const object = selected();
    if (!object) return;
    const u = unitsPerPixel();
    const outline = { fill: 'none', class: 'ninja-stage-outline', 'stroke-width': 1.5 * u, 'stroke-dasharray': `${4 * u} ${3 * u}` };
    if (object.type === 'arrow') {
      addHandle('start', object.points[0], object.points[1]);
      addHandle('end', object.points[2], object.points[3]);
      return;
    }
    if (object.type === 'pen') {
      const b = ninjaStageBounds(object, numbers);
      handles.appendChild(ninjaStageEl('rect', { x: b.left - 4, y: b.top - 4, width: b.right - b.left + 8, height: b.bottom - b.top + 8, ...outline }));
      return;
    }
    const { w, h } = ninjaStageSize(object, numbers);
    handles.appendChild(ninjaStageEl('rect', {
      x: -w / 2 - 2, y: -h / 2 - 2, width: w + 4, height: h + 4,
      transform: `translate(${object.x} ${object.y}) rotate(${object.rot})`, ...outline,
    }));
    const corner = ninjaStageTurn(w / 2 + 2, h / 2 + 2, object.rot);
    addHandle('size', object.x + corner.x, object.y + corner.y);
    // Above the figure, or below when that would be outside the drawing.
    const reach = h / 2 + 2 + 22 * u;
    let top = ninjaStageTurn(0, -reach, object.rot);
    if (object.y + top.y < 6 * u) top = ninjaStageTurn(0, reach, object.rot);
    addHandle('turn', object.x + top.x, object.y + top.y);
  }

  function render() {
    const object = selected();
    for (const btn of tools.children) btn.classList.toggle('active', btn.dataset.tool === tool);
    const shownColor = object ? object.color : color;
    for (const btn of swatches.children) {
      btn.classList.toggle('ninja-stage-swatch-selected', btn.dataset.color === shownColor);
      btn.setAttribute('aria-pressed', btn.dataset.color === shownColor ? 'true' : 'false');
    }
    undo.disabled = !history.length;
    hint.textContent = NINJA_STAGE_TOOLS.find((t) => t.key === tool).hint;
    svg.dataset.tool = tool;
    // Kept in the layout, so the modal doesn't jump when something is selected.
    panel.classList.toggle('ninja-stage-panel-off', !object);
    labelInput.disabled = !canHaveLabel(object);
    deleteBtn.disabled = !object;
    labelInput.value = canHaveLabel(object) ? object.text : '';
    itemsWrap.hidden = !items.length;
    itemsTitle.textContent = canHaveLabel(object)
      ? 'Rekvisitter i den valgte figur:'
      : 'Klik på en rekvisit for at sætte den på scenen:';
    for (const chip of itemChips.children) {
      const on = canHaveLabel(object) && object.itemIds.includes(chip.dataset.item);
      chip.classList.toggle('ninja-stage-chip-on', on);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
      chip.classList.toggle('ninja-stage-chip-placed', list.some((o) => (o.itemIds || []).includes(chip.dataset.item)));
    }
    clearBtn.disabled = !list.length;
    renderDrawing();
  }

  // ── Pointer ──
  function pointAt(e) {
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
    return { x: ninjaStageClamp(p.x, 0, NINJA_STAGE_W), y: ninjaStageClamp(p.y, 0, NINJA_STAGE_H) };
  }

  svg.addEventListener('pointerdown', (e) => {
    if (drag || e.button > 0) return;
    e.preventDefault();
    if (document.activeElement === labelInput) labelInput.blur();
    svg.focus({ preventScroll: true });
    svg.setPointerCapture(e.pointerId);
    const start = pointAt(e);
    const before = JSON.stringify(list);
    const base = { pointerId: e.pointerId, start, before, moved: false };
    if (tool === 'select') {
      const handle = e.target.closest('[data-handle]');
      if (handle && selected()) {
        drag = { ...base, kind: handle.dataset.handle, object: selected() };
        return;
      }
      const hit = e.target.closest('[data-id]');
      selectedId = hit ? hit.dataset.id : null;
      drag = hit ? { ...base, kind: 'move', object: selected() } : null;
      render();
      return;
    }
    if (tool === 'text') {
      const object = { id: ninjasNewId(), type: 'text', color: color === 'blue' ? 'black' : color, x: ninjaStageRound(start.x), y: ninjaStageRound(start.y), w: 40, h: 14, rot: 0, text: 'Tekst', itemIds: [] };
      remember();
      list.push(object);
      selectedId = object.id;
      tool = 'select';
      render();
      labelInput.focus();
      labelInput.select();
      return;
    }
    const id = ninjasNewId();
    if (tool === 'pen' || tool === 'arrow') {
      const lineColor = color === 'blue' ? 'black' : color; // blue is only the default for shapes
      const p = [ninjaStageRound(start.x), ninjaStageRound(start.y)];
      list.push({ id, type: tool, color: lineColor, points: tool === 'arrow' ? [...p, ...p] : p });
    } else {
      list.push({ id, type: tool, color, x: start.x, y: start.y, w: 4, h: 4, rot: 0, text: '', itemIds: [] });
    }
    drag = { ...base, kind: `new-${tool}`, id };
  });

  svg.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const p = pointAt(e);
    // A shaky click isn't a drag.
    if (!drag.moved && Math.hypot(p.x - drag.start.x, p.y - drag.start.y) < 3 * unitsPerPixel()) return;
    drag.moved = true;
    const o = drag.object;
    if (drag.kind === 'move') {
      replace(ninjaStageMoved(o, p.x - drag.start.x, p.y - drag.start.y, numbers));
    } else if (drag.kind === 'start' || drag.kind === 'end') {
      const points = o.points.slice();
      points.splice(drag.kind === 'start' ? 0 : 2, 2, ninjaStageRound(p.x), ninjaStageRound(p.y));
      replace({ ...o, points });
    } else if (drag.kind === 'turn') {
      // The knob is above the figure (or below it, near the top edge).
      const degrees = (Math.atan2(p.y - o.y, p.x - o.x) * 180) / Math.PI;
      const grabbed = (Math.atan2(drag.start.y - o.y, drag.start.x - o.x) * 180) / Math.PI;
      const rot = Math.round((o.rot + degrees - grabbed) / 15) * 15;
      replace({ ...o, rot: ((rot % 360) + 360) % 360 });
    } else if (drag.kind === 'size') {
      // The opposite corner stays where it is.
      const size = ninjaStageSize(o, numbers);
      const corner = ninjaStageTurn(-size.w / 2, -size.h / 2, o.rot);
      const by = ninjaStageTurn(p.x - drag.start.x, p.y - drag.start.y, -o.rot);
      if (o.type === 'text') {
        const h = ninjaStageRound(ninjaStageClamp(o.h * (1 + by.y / size.h), 6, 60));
        replace({ ...o, h });
      } else {
        const w = ninjaStageRound(ninjaStageClamp(o.w + by.x, 8, NINJA_STAGE_W));
        const h = ninjaStageRound(ninjaStageClamp(o.h + by.y, 6, NINJA_STAGE_H));
        const middle = ninjaStageTurn(w / 2, h / 2, o.rot);
        replace({ ...o, w, h, x: ninjaStageRound(o.x + corner.x + middle.x), y: ninjaStageRound(o.y + corner.y + middle.y) });
      }
    } else if (drag.kind === 'new-pen') {
      const pen = list.find((x) => x.id === drag.id);
      for (const ev of (e.getCoalescedEvents ? e.getCoalescedEvents() : [e])) {
        const q = pointAt(ev);
        const n = pen.points.length;
        if (n < 4000 && Math.hypot(q.x - pen.points[n - 2], q.y - pen.points[n - 1]) > 0.8) {
          pen.points.push(ninjaStageRound(q.x), ninjaStageRound(q.y));
        }
      }
    } else if (drag.kind === 'new-arrow') {
      const arrow = list.find((x) => x.id === drag.id);
      arrow.points.splice(2, 2, ninjaStageRound(p.x), ninjaStageRound(p.y));
    } else {
      const shape = list.find((x) => x.id === drag.id);
      Object.assign(shape, {
        x: ninjaStageRound((p.x + drag.start.x) / 2), y: ninjaStageRound((p.y + drag.start.y) / 2),
        w: ninjaStageRound(Math.max(4, Math.abs(p.x - drag.start.x))), h: ninjaStageRound(Math.max(4, Math.abs(p.y - drag.start.y))),
      });
    }
    renderDrawing();
  });

  function endDrag(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const done = drag;
    drag = null;
    if (done.kind.startsWith('new-')) {
      const object = list.find((x) => x.id === done.id);
      if (object.points) {
        // A tap with the pen or the arrow draws nothing.
        if (!done.moved || object.points.length < 4) { list = JSON.parse(done.before); render(); return; }
        if (object.type === 'pen') {
          let points = ninjaStageSimplify(object.points);
          for (let t = 1.4; points.length > 1200; t *= 2) points = ninjaStageSimplify(points, t);
          object.points = points;
        }
      } else if (!done.moved || (object.w < 8 && object.h < 8)) {
        // A click: the usual size, around the click.
        const round = object.type === 'circle';
        Object.assign(object, { x: ninjaStageRound(done.start.x), y: ninjaStageRound(done.start.y), w: round ? 36 : 60, h: round ? 36 : 28 });
      }
      // The pen stays, as a drawing is usually more than one stroke.
      if (object.type !== 'pen') { tool = 'select'; selectedId = object.id; }
    }
    if (JSON.stringify(list) !== done.before) {
      nudging = false;
      history.push(done.before);
      if (history.length > 100) history.shift();
    }
    render();
  }
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);

  // ── Keyboard ── (capture: before the modal's own Escape-to-close)
  function onKeydown(e) {
    if (!modal.isConnected || document.querySelector('.site-confirm-modal')) return;
    const typing = document.activeElement === labelInput;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !typing) {
      e.preventDefault();
      undoLast();
      return;
    }
    if (e.key === 'Escape' && (selectedId || tool !== 'select')) {
      e.stopPropagation();
      selectedId = null;
      tool = 'select';
      if (typing) svg.focus();
      render();
      return;
    }
    if (document.activeElement !== svg || !selected()) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      deleteSelected();
      return;
    }
    const step = e.shiftKey ? 10 : 2;
    const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!move) return;
    e.preventDefault();
    if (!nudging) { remember(); nudging = true; }
    replace(ninjaStageMoved(selected(), move[0], move[1], numbers));
    undo.disabled = false;
    renderDrawing();
  }
  document.addEventListener('keydown', onKeydown, true);

  // ── Actions ──
  actions.classList.add('ninjas-modal-actions');
  const clearBtn = ninjasPillBtn('Ryd alt', 'site-btn-danger');
  clearBtn.addEventListener('click', () => { remember(); list = []; selectedId = null; render(); });
  const save = ninjasPillBtn('Gem', 'site-btn-success');
  save.addEventListener('click', async () => {
    // A text with nothing in it can't be seen, so it isn't kept.
    list = list.filter((o) => o.type !== 'text' || ninjaStageLabel(o, numbers).trim());
    const { set, remove } = changed();
    if (!set.length && !remove.length) { close(); return; }
    error.textContent = '';
    save.disabled = true;
    saving = true;
    const message = await onSave(set, remove);
    saving = false;
    save.disabled = false;
    if (message !== null) { error.textContent = message; return; }
    close();
  });
  actions.append(clearBtn, save);
  render();
  svg.focus({ preventScroll: true });
}
