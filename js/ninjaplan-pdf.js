/* =========================================================
   Matematikrevyen – the Ninjaplan's PDFs (ninjas.html)

   The download buttons on Plan, Overblik and Person, and "Download alle" in
   the Person menu. The PDF is made in the browser: ninjaplan.js builds the
   same content as on the page, the browser lays it out on a hidden sheet as
   wide as the paper (.ninjaplan-pdf in ninjaplan.css), and what it laid out
   is copied to the PDF piece by piece, as real text and lines. That way the
   margins and page breaks are the same in every browser, which they aren't
   with its print dialog.

   So how a page looks is decided in the CSS. The copying only knows what
   these sheets use: text, backgrounds, solid and dashed borders, an outline,
   and the stage drawing.

   Entry point: ninjasPdfDownload(). Loaded before ninjas.js, so only
   functions and constants here.
   ========================================================= */

'use strict';

// Millimetres. x and y are the margins at the sides and at top and bottom.
const NINJAS_PDF_PAPER = {
  plan: { width: 210, height: 297, x: 10, y: 10 },
  overblik: { width: 297, height: 210, x: 7, y: 7 },
  person: { width: 210, height: 297, x: 15, y: 12 },
};
const NINJAS_PDF_PX_PER_MM = 96 / 25.4;
const NINJAS_PDF_PT_PER_MM = 72 / 25.4;

// The site's font again, as a PDF can't hold the .woff2 files: only Latin and
// Greek letters, arrows and signs, made from those files with fonttools.
const NINJAS_PDF_FONTS = {
  roman: 'fonts/computer-modern/CMUSerif-Roman-pdf.ttf',
  bold: 'fonts/computer-modern/CMUSerif-Bold-pdf.ttf',
  boldItalic: 'fonts/computer-modern/CMUSerif-BoldItalic-pdf.ttf',
};

// ── The download ─────────────────────────────────────────────
// view: 'plan', 'overblik' or 'person', which takes the names to make a page
// for. `suffix` ends the file's name. `btn` can't be clicked meanwhile.
async function ninjasPdfDownload(btn, view, names, suffix) {
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); // commits what is being typed
  siteCloseFieldPopup();
  const revy = ninjasRevyOptions().find((o) => o.value === ninjasFolder);
  const title = ['Ninjaplan', revy ? revy.label : '', suffix].filter(Boolean).join(' ');
  btn.disabled = true;
  try {
    const sheet = ninjasPdfBuildSheet(view, names); // before the wait, so it is what was on screen at the click
    const tools = await ninjasPdfLoadTools();
    const bytes = await ninjasPdfMake(tools, view, sheet, title);
    ninjasPdfSave(new Blob([bytes], { type: 'application/pdf' }), `${title.replace(/[\\/:*?"<>|]/g, '-')}.pdf`);
  } catch (e) {
    console.error(e);
    siteShowToast(e.message === 'load' ? 'Kunne ikke hente PDF-værktøjet. Prøv igen.' : 'Kunne ikke lave PDF’en.');
  } finally {
    btn.disabled = false;
  }
}

function ninjasPdfSave(blob, name) { // copy of band.js's bandSaveBlob
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10 * 1000);
}

// pdf-lib, its font reader and the fonts (about 1.5 MB), only fetched when
// somebody makes a PDF.
let ninjasPdfToolsPromise = null;
function ninjasPdfLoadTools() {
  if (!ninjasPdfToolsPromise) {
    const script = (src) => new Promise((resolve, reject) => {
      const node = document.createElement('script');
      node.src = src;
      node.onload = resolve;
      node.onerror = () => reject(new Error('load'));
      document.head.appendChild(node);
    });
    const file = async (src) => {
      const res = await fetch(src).catch(() => null);
      if (!res || !res.ok) throw new Error('load');
      return res.arrayBuffer();
    };
    ninjasPdfToolsPromise = Promise.all([
      script('js/vendor/pdf-lib.min.js'),
      script('js/vendor/fontkit.umd.min.js'),
      // The page's own copies too, or the sheet is laid out in another font.
      ...['', 'bold ', 'italic bold '].map((style) => document.fonts.load(`${style}10px "Computer Modern Serif"`)),
      ...Object.values(NINJAS_PDF_FONTS).map(file),
    ]).then((loaded) => ({ PDFLib: window.PDFLib, fontkit: window.fontkit, files: loaded.slice(-3) }))
      .catch((e) => { ninjasPdfToolsPromise = null; throw e; });
  }
  return ninjasPdfToolsPromise;
}

// ── The sheet ────────────────────────────────────────────────
function ninjasPdfBuildSheet(view, names) {
  const sheet = el('div', `ninjaplan-pdf ninjaplan-pdf-${view}`);
  ninjasPrinting = true; // no edit fields, whatever the page shows
  try {
    if (view === 'person') {
      for (const name of names) {
        const page = el('section');
        ninjasPlanBuildPerson(page, name);
        sheet.appendChild(page);
      }
    } else if (view === 'overblik') {
      ninjasPlanBuildOverview(sheet);
      sheet.prepend(el('h2', null, 'Ninjaplan'));
    } else {
      ninjasPlanBuildPlan(sheet);
      sheet.firstChild.prepend(el('h2', null, 'Ninjaplan'));
    }
  } finally {
    ninjasPrinting = false;
  }
  // The browser doesn't tell where it puts a list's numbers or a ::before,
  // so here they are elements.
  for (const li of sheet.querySelectorAll('.ninjaplan-read li')) {
    li.prepend(el('span', 'ninjaplan-pdf-number', `${[...li.parentNode.children].indexOf(li) + 1}.`));
  }
  for (const media of sheet.querySelectorAll('.ninjaplan-media')) {
    media.prepend(el('span'));
    media.append(el('span'));
  }
  return sheet;
}

async function ninjasPdfMake({ PDFLib, fontkit, files }, view, sheet, title) {
  const doc = await PDFLib.PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle(title);
  doc.setLanguage('da');
  const fonts = {};
  for (const [i, key] of Object.keys(NINJAS_PDF_FONTS).entries()) {
    const font = await doc.embedFont(files[i], { subset: true });
    fonts[key] = { font, has: new Set(font.getCharacterSet()) };
  }
  fonts.drawing = { font: await doc.embedFont(PDFLib.StandardFonts.Helvetica) };
  fonts.drawing.has = new Set(fonts.drawing.font.getCharacterSet());

  const paper = NINJAS_PDF_PAPER[view];
  const width = (paper.width - 2 * paper.x) * NINJAS_PDF_PX_PER_MM;
  const height = (paper.height - 2 * paper.y) * NINJAS_PDF_PX_PER_MM;
  sheet.style.width = `${width}px`;
  document.body.appendChild(sheet);
  try {
    let pages;
    if (view === 'plan') pages = ninjasPdfSplitPlan(sheet, height);
    else if (view === 'person') pages = [...sheet.children].map((page) => [page]);
    else {
      ninjasPdfFitOverview(sheet, height);
      pages = [[...sheet.children]];
    }
    for (const nodes of pages) ninjasPdfDrawPage(PDFLib, doc, fonts, paper, nodes);
  } finally {
    sheet.remove();
  }
  return doc.save();
}

const ninjasPdfTop = (nodes) => nodes[0].getBoundingClientRect().top;
const ninjasPdfBottom = (nodes) => nodes[nodes.length - 1].getBoundingClientRect().bottom;

// Which elements go on which page. A scene is never split, and stays with
// the act's heading or the video just before it.
function ninjasPdfSplitPlan(sheet, height) {
  const pages = [];
  for (const act of sheet.querySelectorAll('.ninjaplan-act')) {
    const blocks = [];
    let block = [];
    for (const node of act.children) {
      block.push(node);
      if (node.classList.contains('ninjaplan-box')) { blocks.push(block); block = []; }
    }
    if (blocks.length) blocks[blocks.length - 1].push(...block); // videos after the last scene
    else blocks.push(block);

    let page = act.classList.contains('ninjaplan-act-break') ? null : pages[pages.length - 1];
    for (const nodes of blocks) {
      if (!page || ninjasPdfBottom(nodes) - ninjasPdfTop(page) > height) {
        page = [];
        pages.push(page);
      }
      page.push(...nodes);
    }
  }
  return pages;
}

// Makes the table fill the page, whatever the number of people and scenes.
// The scenes share the width the names leave, their titles get just the
// height they need, and the people share the rest.
function ninjasPdfFitOverview(sheet, height) {
  const table = sheet.querySelector('table');
  if (!table) return; // no names yet
  const mm = NINJAS_PDF_PX_PER_MM;
  const set = (name, px) => table.style.setProperty(name, `${px}px`);
  const names = [...table.querySelectorAll('.ninjaplan-ov-name')];
  const titles = [...table.querySelectorAll('.ninjaplan-ov-scene > span')];
  const top = table.getBoundingClientRect().top - ninjasPdfTop([sheet]);
  const actHeight = table.rows[0].getBoundingClientRect().height;
  let titleHeight = 30 * mm;
  // Each depends on the others, but after two rounds nothing moves.
  for (let round = 0; round < 2; round++) {
    const row = Math.min(9 * mm, (height - top - actHeight - titleHeight - 1) / names.length);
    set('--ov-row', row);
    set('--ov-font', Math.min(row * 0.72, 4 * mm));
    set('--ov-name', Math.max(...names.map((n) => n.getBoundingClientRect().width)) + 2 * mm);
    const column = titles[0].parentNode.getBoundingClientRect().width;
    const fits = (title) => title.scrollHeight <= title.clientHeight + 1 && title.getBoundingClientRect().width <= column - 2;
    for (titleHeight = 18 * mm; titleHeight < 70 * mm; titleHeight += mm) {
      set('--ov-title', titleHeight);
      if (titles.every(fits)) break;
    }
    titleHeight = titles[0].parentNode.getBoundingClientRect().height;
  }
}

// ── Copying to the PDF ───────────────────────────────────────
// Draws the elements on a new page. If they are taller than the page, they
// are made smaller, so nothing is ever cut off.
function ninjasPdfDrawPage(PDFLib, doc, fonts, paper, nodes) {
  const page = doc.addPage([paper.width * NINJAS_PDF_PT_PER_MM, paper.height * NINJAS_PDF_PT_PER_MM]);
  const area = { left: nodes[0].getBoundingClientRect().left, top: ninjasPdfTop(nodes), width: nodes[0].getBoundingClientRect().width };
  const room = (paper.height - 2 * paper.y) * NINJAS_PDF_PX_PER_MM;
  const fit = Math.min(1, room / (ninjasPdfBottom(nodes) - area.top));
  const scale = (72 / 96) * fit;
  const add = (...operators) => page.pushOperators(...operators);
  const move = (a, b, c, d, e, f) => add(PDFLib.concatTransformationMatrix(a, b, c, d, e, f));

  // From here on everything is in the browser's own coordinates: pixels, with
  // y going down.
  move(scale, 0, 0, -scale,
    paper.x * NINJAS_PDF_PT_PER_MM + (area.width * (0.75 - scale)) / 2,
    (paper.height - paper.y) * NINJAS_PDF_PT_PER_MM);
  move(1, 0, 0, 1, -area.left, -area.top);

  // [r, g, b] from 0 to 1 on white paper, or null if there is nothing to see.
  function color(css) {
    if (css[0] === '#') return [1, 3, 5].map((i) => parseInt(css.slice(i, i + 2), 16) / 255);
    const [r, g, b, a = 1] = css.match(/[\d.]+/g).map(Number);
    return a ? [r, g, b].map((v) => (v / 255) * a + 1 - a) : null;
  }
  // The page's own name for a font, made the first time it is used here.
  const names = new Map();
  const fontName = (font) => {
    if (!names.has(font)) names.set(font, page.node.newFontDictionary(font.name, font.ref));
    return names.get(font);
  };
  const isWhite = (rgb) => rgb.every((v) => v === 1);

  function fillRect(x, y, w, h, rgb) {
    add(PDFLib.setFillingRgbColor(...rgb), PDFLib.rectangle(x, y, w, h), PDFLib.fill());
  }

  // One side of a box, inside its edge as the browser does.
  function drawBorder(box, side, style) {
    const kind = style[`border${side}Style`];
    const width = parseFloat(style[`border${side}Width`]);
    const rgb = color(style[`border${side}Color`]);
    if (kind === 'none' || !width || !rgb) return;
    const lying = side === 'Top' || side === 'Bottom';
    const x = side === 'Right' ? box.right - width : box.left;
    const y = side === 'Bottom' ? box.bottom - width : box.top;
    if (kind !== 'dashed') {
      fillRect(x, y, lying ? box.width : width, lying ? width : box.height, rgb);
      return;
    }
    const [cx, cy] = lying ? [x, y + width / 2] : [x + width / 2, y];
    const dash = Math.max(3, width * 2);
    add(PDFLib.pushGraphicsState(), PDFLib.setStrokingRgbColor(...rgb), PDFLib.setLineWidth(width),
      PDFLib.setDashPattern([dash, dash], 0), PDFLib.moveTo(cx, cy),
      lying ? PDFLib.lineTo(box.right, cy) : PDFLib.lineTo(cx, box.bottom), PDFLib.stroke(), PDFLib.popGraphicsState());
  }

  // What shows a text: its letters, with the pairs that belong closer together
  // ("To", "Wa") moved like the browser does. pdf-lib only writes the letters.
  function showText(font, text) {
    const letters = font.encodeText(text);
    const file = font.embedder.font;
    if (!file.layout) return { operator: PDFLib.showText(letters), kern: 0 }; // Helvetica, which isn't in the PDF
    const { glyphs, positions } = file.layout(text, font.embedder.fontFeatures);
    const kerns = glyphs.map((glyph, i) => ((glyph.advanceWidth - positions[i].xAdvance) * 1000) / file.unitsPerEm);
    const codes = letters.asString().match(/.{4}/g);
    const line = doc.context.obj(codes.flatMap((code, i) => [PDFLib.PDFHexString.of(code), kerns[i]]));
    return { operator: PDFLib.PDFOperator.of('TJ', [line]), kern: kerns.reduce((a, b) => a + b, 0) };
  }

  // Text from x, y (on the line it stands on). Letters the font doesn't have
  // are taken from the regular one, thickened if it is for the bold ones,
  // which have no Greek.
  function drawText(text, x, y, size, key, rgb, upwards) {
    let at = 0;
    const parts = [];
    for (const letter of text) {
      const use = fonts[key].has.has(letter.codePointAt(0)) ? key : 'roman';
      const last = parts[parts.length - 1];
      if (last && last.use === use) last.text += letter;
      else parts.push({ use, text: letter });
    }
    for (const { use, text: part } of parts) {
      const { font } = fonts[use];
      const { operator, kern } = showText(font, part);
      const thicken = use !== key && key !== 'drawing';
      if (thicken) add(PDFLib.setStrokingRgbColor(...rgb), PDFLib.setLineWidth(size / 30));
      add(PDFLib.beginText(), PDFLib.setFillingRgbColor(...rgb), PDFLib.setFontAndSize(fontName(font), size),
        PDFLib.setTextRenderingMode(thicken ? PDFLib.TextRenderingMode.FillAndOutline : PDFLib.TextRenderingMode.Fill),
        upwards ? PDFLib.setTextMatrix(0, -1, -1, 0, x, y - at) : PDFLib.setTextMatrix(1, 0, 0, -1, x + at, y),
        operator, PDFLib.endText());
      at += font.widthOfTextAtSize(part, size) - (kern * size) / 1000;
    }
  }

  function drawTextNode(node) {
    const style = getComputedStyle(node.parentElement);
    const size = parseFloat(style.fontSize);
    const bold = Number(style.fontWeight) >= 600;
    const key = !bold ? 'roman' : style.fontStyle === 'italic' ? 'boldItalic' : 'bold';
    const upwards = style.writingMode === 'vertical-rl'; // Overblik's scene titles, which the CSS also turns around
    const { ascent, descent } = ninjasPdfFontHeight(style);
    for (const { text, box } of ninjasPdfLines(node, upwards)) {
      if (upwards) drawText(text, (box.left + box.right + ascent - descent) / 2, box.bottom, size, key, color(style.color), true);
      else drawText(text, box.left, box.top + ascent, size, key, color(style.color));
    }
  }

  // The stage drawing: groups of paths, rects, ellipses and lines of text,
  // as ninja-stage.js makes them.
  function drawStage(svg) {
    const box = svg.getBoundingClientRect();
    const zoom = box.width / svg.viewBox.baseVal.width;
    add(PDFLib.pushGraphicsState(), PDFLib.rectangle(box.left, box.top, box.width, box.height), PDFLib.clip(), PDFLib.endPath());
    move(zoom, 0, 0, zoom, box.left, box.top);
    for (const group of svg.children) {
      add(PDFLib.pushGraphicsState());
      const turn = group.transform.baseVal.consolidate();
      if (turn) move(turn.matrix.a, turn.matrix.b, turn.matrix.c, turn.matrix.d, turn.matrix.e, turn.matrix.f);
      for (const shape of group.children) drawShape(shape, (name) => shape.getAttribute(name) || group.getAttribute(name));
      add(PDFLib.popGraphicsState());
    }
    add(PDFLib.popGraphicsState());
  }

  function drawShape(shape, get) {
    if (shape.tagName === 'text') {
      const size = Number(get('font-size'));
      for (const line of shape.children) {
        const text = line.textContent;
        const known = [...text].every((letter) => fonts.drawing.has.has(letter.codePointAt(0)));
        const key = known ? 'drawing' : 'roman';
        drawText(text, -fonts[key].font.widthOfTextAtSize(text, size) / 2, Number(line.getAttribute('y')), size, key, color(get('fill')));
      }
      return;
    }
    add(PDFLib.setStrokingRgbColor(...color(get('stroke'))), PDFLib.setLineWidth(Number(get('stroke-width'))),
      PDFLib.setLineCap(get('stroke-linecap') === 'round' ? PDFLib.LineCapStyle.Round : PDFLib.LineCapStyle.Butt),
      PDFLib.setLineJoin(get('stroke-linejoin') === 'round' ? PDFLib.LineJoinStyle.Round : PDFLib.LineJoinStyle.Miter));
    if (shape.tagName === 'path') {
      let x = 0;
      let y = 0;
      for (const [, command, rest] of get('d').matchAll(/([MLHVZ])([^MLHVZ]*)/g)) {
        const numbers = (rest.match(/-?[\d.]+(e-?\d+)?/g) || []).map(Number);
        if (command === 'Z') { add(PDFLib.closePath()); continue; }
        if (command === 'H') [x] = numbers;
        else if (command === 'V') [y] = numbers;
        else [x, y] = numbers;
        add(command === 'M' ? PDFLib.moveTo(x, y) : PDFLib.lineTo(x, y));
      }
    } else if (shape.tagName === 'rect') {
      add(PDFLib.rectangle(...['x', 'y', 'width', 'height'].map((name) => Number(get(name)))));
    } else { // an ellipse around 0, 0
      const rx = Number(get('rx'));
      const ry = Number(get('ry'));
      const k = 0.5523; // four curves with this much bend are as good as an ellipse
      add(PDFLib.moveTo(rx, 0),
        PDFLib.appendBezierCurve(rx, ry * k, rx * k, ry, 0, ry), PDFLib.appendBezierCurve(-rx * k, ry, -rx, ry * k, -rx, 0),
        PDFLib.appendBezierCurve(-rx, -ry * k, -rx * k, -ry, 0, -ry), PDFLib.appendBezierCurve(rx * k, -ry, rx, -ry * k, rx, 0));
    }
    const fill = get('fill');
    if (fill === 'none') add(PDFLib.stroke());
    else add(PDFLib.setFillingRgbColor(...color(fill)), PDFLib.fillAndStroke());
  }

  function draw(node) {
    if (node.nodeType === Node.TEXT_NODE) { drawTextNode(node); return; }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.tagName.toLowerCase() === 'svg') { drawStage(node); return; }
    const style = getComputedStyle(node);
    const box = node.getBoundingClientRect();
    const back = color(style.backgroundColor);
    // White on white paper could only eat a bit of the line next to it.
    if (back && !isWhite(back)) fillRect(box.left, box.top, box.width, box.height, back);
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) drawBorder(box, side, style);
    if (style.outlineStyle === 'solid') { // always just inside the box here
      const width = parseFloat(style.outlineWidth);
      add(PDFLib.setStrokingRgbColor(...color(style.outlineColor)), PDFLib.setLineWidth(width),
        PDFLib.rectangle(box.left + width / 2, box.top + width / 2, box.width - width, box.height - width), PDFLib.stroke());
    }
    node.childNodes.forEach(draw);
  }
  nodes.forEach(draw);
}

// The text line by line, as the browser has broken it, each with where it
// starts. Only the first letter's place is used: some browsers (Safari) round
// the places of the words after it, which gives uneven spaces.
function ninjasPdfLines(textNode, upwards) {
  const range = document.createRange();
  const boxes = (from, to) => {
    range.setStart(textNode, from);
    range.setEnd(textNode, to);
    return range.getClientRects();
  };
  const lines = [];
  const add = (text, box, space) => {
    const line = lines[lines.length - 1];
    if (line && Math.abs(upwards ? box.left - line.box.left : box.top - line.box.top) < 2) line.text += space + text;
    else lines.push({ text, box });
  };
  for (const { 0: word, index } of textNode.data.matchAll(/\S+/g)) {
    const found = boxes(index, index + word.length);
    if (found.length === 1) { add(word, found[0], ' '); continue; }
    // Broken over two lines, after a hyphen or because it is too long.
    let at = index;
    for (const letter of word) {
      const [box] = boxes(at, at + letter.length);
      if (box) add(letter, box, at === index ? ' ' : '');
      at += letter.length;
    }
  }
  return lines;
}

// How far a font reaches over and under the line it stands on, in the whole
// pixels browsers lay text out with.
const ninjasPdfFontHeights = new Map();
function ninjasPdfFontHeight(style) {
  const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  if (!ninjasPdfFontHeights.has(font)) {
    const context = document.createElement('canvas').getContext('2d');
    context.font = font;
    const { fontBoundingBoxAscent, fontBoundingBoxDescent } = context.measureText('x');
    ninjasPdfFontHeights.set(font, { ascent: Math.round(fontBoundingBoxAscent), descent: Math.round(fontBoundingBoxDescent) });
  }
  return ninjasPdfFontHeights.get(font);
}
