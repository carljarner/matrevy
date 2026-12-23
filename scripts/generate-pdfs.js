#!/usr/bin/env node
'use strict';
// Generates Aktoversigt.pdf / Rolleoversigt.pdf / manus.pdf (plus one
// PDF per sketch/song) straight from data/scenes.json + data/cast.json —
// the same three deliverables the revue's old Perl/LaTeX toolchain
// (matrevy/RevyTeX's acts.pl/roles.pl/manus.pl) used to produce, reimplemented
// here in Node.
//
// data/scenes.json stays the sole source of truth (edited via manus.html's
// Main Manus View, particularly the "Manus" tab's scriptBody/status/melody/
// writtenBy/sourceProduction/sourceYear fields) — this script only ever
// *reads* it. It DOES write back into archive/<folder>/'s stored per-scene
// .tex sources (deriveSourceTexPath, below) — overwriting the original
// as-submitted script with the final, currently-edited text/roles, so the
// archived .tex always matches the archived .pdf it was compiled from. Every
// other output (Aktoversigt/Rolleoversigt/Manuskript/per-scene .pdf) remains
// disposable/regeneratable.
//
// Run manually after editing scenes (like scripts/embed-scenes.js):
//   node scripts/generate-pdfs.js
//
// Prerequisites (NOT part of the deployed site's own zero-dependency stack —
// scoped entirely to this one dev-only script, see package.json):
//   - a local TeX Live/MacTeX install providing `pdflatex` on PATH
//   - `npm install` once, for the pdf-lib dependency used to merge the
//     per-scene PDFs into manus.pdf
//
// manus/revy.sty (the real DIKUrevy/RevyTeX style file, already vendored in
// this repo) supplies every sketch/song document's actual typesetting
// (\role, \begin{roles}, \begin{sketch}/\begin{song}, \says/\sings, the
// page-heading macros) — see manus/skabelon-sketch.tex/skabelon-sang.tex for
// the blank template this script's per-scene .tex mirrors. Aktoversigt/
// Rolleoversigt only borrow revy.sty for their own \maketitle title block;
// their body content (an enumerate list, and a giant rotated-header table)
// is plain LaTeX with no revy.sty environments involved, matching how the
// original acts.pl/roles.pl generated them.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = p => path.join(__dirname, '..', p);
const readJson = p => JSON.parse(fs.readFileSync(root(p), 'utf8'));

const BUILD_DIR = root('.pdf-build');
const REVY_STY = root('manus/revy.sty');

// ── Role classification (duplicated a third time — see import.js's and
// manus.js's own copies of this exact table/logic. manus.js's file header
// already documents why this codebase duplicates rather than cross-file-
// reuses this: the three call sites are a browser event-handler file, a
// second browser file, and now a standalone Node script with no shared
// module setup in this zero-dependency codebase.) Used only to derive the
// "Roller:" list's explanation text (e.g. "Instruktør") from a scene's raw
// cast[].role codes — a good default, not a perfect match for hand-picked
// wording real manuscripts sometimes use (see the plan's noted fidelity gap).
const ROLE_CATEGORIES = ['Instruktør', 'Koreograf', 'Skuespil', 'Sang/Rap', 'Dans', 'Kor', 'Statist', 'Ninja'];

function classifyRoleCode(code, isSong, isDans) {
  const raw = code.trim();
  const c = raw.toUpperCase();
  if (raw.includes('I')) return 'Instruktør';
  if (c.includes('Y')) return 'Koreograf';
  if (c.startsWith('ST')) return 'Statist';
  if (isSong) {
    if (c.includes('D')) return 'Dans';
    if (c.startsWith('K')) return 'Kor';
    if (c.includes('N')) return 'Ninja';
    return 'Sang/Rap';
  }
  if (isDans && c.includes('D')) return 'Dans';
  if (c.includes('N')) return 'Ninja';
  return 'Skuespil';
}

function classifyOrKeep(code, isSong, isDans) {
  return ROLE_CATEGORIES.includes(code) ? code : classifyRoleCode(code, isSong, isDans);
}

// Duplicated verbatim from manus.js's castRoleLabels() — see its own doc
// comment there for why this exists: Rollefordeling only ever captures a
// cast member's broad classified category (never a distinguishing per-person
// code), so this assigns each cast entry a label unique *within its own
// scene* (the bare category, or category+ordinal when more than one person
// shares it) — this is what actually goes in \role{<label>}, and what the
// scene's own scriptBody (written in the Manus tab, which showed the writer
// this exact same label) references in \says{<label>}/\sings{<label>}.
function castRoleLabels(entries) {
  const counts = new Map();
  for (const e of entries) counts.set(e.category, (counts.get(e.category) || 0) + 1);
  const seen = new Map();
  return entries.map((e) => {
    if (counts.get(e.category) <= 1) return { ...e, label: e.category };
    const n = (seen.get(e.category) || 0) + 1;
    seen.set(e.category, n);
    return { ...e, label: `${e.category}${n}` };
  });
}

// ── Small helpers ────────────────────────────────────────────
// Escapes plain-data strings (names, status text, act labels) before they're
// interpolated into generated LaTeX source. NEVER applied to
// scene.scriptBody, which is already real LaTeX written by a human in the
// Manus tab — escaping that would double-escape every macro in it. Also
// never applied to scene.name/title (see buildSceneTex/buildAktoversigtTex/
// buildRolleoversigtTex below) — a title may itself be real LaTeX (e.g.
// "$\chi$-faktor", typed via the Manus tab's title header field), same
// reasoning as scriptBody/writtenBy/melody.
function texEscape(value) {
  return String(value == null ? '' : value).replace(/[\\&%$#_{}~^]/g, (c) => {
    switch (c) {
      case '\\': return '\\textbackslash{}';
      case '~': return '\\textasciitilde{}';
      case '^': return '\\textasciicircum{}';
      default: return '\\' + c;
    }
  });
}

// Mirrors archive.js's slugifyFolderName() convention (CLAUDE.md: "spaces→_,
// æøå transliterated, everything else stripped") — used only as a fallback
// filename for a scene that has no sourcePdf yet (see deriveSourcePdfPath).
const TRANSLIT = { æ: 'ae', ø: 'oe', å: 'aa', Æ: 'Ae', Ø: 'Oe', Å: 'Aa' };
function slugify(name) {
  return String(name)
    .split('').map((ch) => TRANSLIT[ch] || ch).join('')
    .trim().replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9_]/g, '');
}

// Bandsang is treated as song-like: it has lyrics (scriptBody), typeset the
// same way a 'sang' scene is (melody, etc.), just with no cast/roles.
function isSongScene(scene) { return (scene.types || []).some((t) => t === 'sang' || t === 'bandsang'); }
function isDansScene(scene) { return (scene.types || []).includes('dans'); }
function hasScript(scene) {
  return !!scene.scriptBody && (scene.types || []).some((t) => t === 'sketch' || t === 'sang' || t === 'bandsang' || t === 'video');
}

// A manually-added video/bandsang row (see js/manus.js's "Videoer &
// Bandsange" card) has no rehearsable cast and is never schedulable in
// Øveplan — Rolleoversigt (the "Rollefordeling" PDF) exists to show who's
// cast where for rehearsal-scheduling purposes, so these rows are excluded
// from it entirely (mirrors js/manus.js's own manusRowIsManualMedia(), which
// checks `types`, not `origin`, for the identical reason). Manuskript (the
// "Manus" PDF), by contrast, must include everything — see hasScript above.
function isMediaScene(scene) { return (scene.types || []).some((t) => t === 'video' || t === 'bandsang'); }

function deriveSourcePdfPath(scene, currentFolder) {
  if (scene.sourcePdf) return scene.sourcePdf;
  const folder = isSongScene(scene) ? 'songs' : 'sketches';
  return `archive/${currentFolder}/${folder}/${slugify(scene.name)}.pdf`;
}

// Mirrors deriveSourcePdfPath, but for the composed .tex itself (see the
// per-scene compile loop in main(), step 1) — the final, freshly-recomposed
// script source (current cast/roles + current scriptBody) is written back to
// this same path, overwriting whatever was originally submitted there, so
// archive/<folder>/{sketches,songs}/ always reflects the truly final text
// rather than the as-submitted draft.
// The redacted twin of a scene's PDF/.tex (deriveSourcePdfPath/
// deriveSourceTexPath): same file name under archive/<folder>/anonym/.
function anonymPath(realRel, scene, currentFolder) {
  const folder = isSongScene(scene) ? 'songs' : 'sketches';
  return `archive/${currentFolder}/anonym/${folder}/${path.basename(realRel)}`;
}

function deriveSourceTexPath(scene, currentFolder) {
  if (scene.sourceTex) return scene.sourceTex;
  const folder = isSongScene(scene) ? 'songs' : 'sketches';
  return `archive/${currentFolder}/${folder}/${slugify(scene.name)}.tex`;
}

// data/scenes.json has no `melody` field (Main Manus View dropped its melody
// UI — see js/manus.js's own note) even though every submitted song .tex
// still carries a real `\melody{Kunstner: "Originaltitel"}` line (from
// manus/skabelon-sang.tex's own template). Rather than round-tripping that
// through the Manus tool, Aktoversigt just reads it straight off the song's
// already-on-disk sourceTex at generation time — cheap, and always in sync
// with whatever the actual submitted script says.
function extractTexMelody(texSource) {
  const m = texSource.match(/\\melody\{([^}]*)\}/);
  return m ? m[1].trim() : '';
}

// Same situation as melody, one macro over: data/scenes.json has no
// `writtenBy` field, but every real submitted .tex (sketch or song alike)
// has its own `\author{...}` line naming who wrote it (from either
// skabelon's own template), never round-tripped anywhere either.
function extractTexAuthor(texSource) {
  const m = texSource.match(/\\author\{([^}]*)\}/);
  return m ? m[1].trim() : '';
}

// ── Per-scene .tex (mirrors manus/skabelon-sketch.tex/skabelon-sang.tex) ──
// One place computing a scene's cast labels — reused by both the roles
// block below and Rolleoversigt's per-actor columns, so a scene's \role{}
// codes and its Rolleoversigt cells never disagree with each other.
// Prefers a cast entry's real, imported/hand-entered roleCode/description
// (from the Manus page's Rollefordeling tab — see manus.js's own
// castRoleLabels()/manusImportFromTex() for why those exist and how they get
// there) over the auto-generated category+ordinal fallback: a real code
// (e.g. "S1") is what any already-existing scriptBody's \says{}/\sings{}
// calls actually reference, so it must win whenever present.
function sceneCastLabels(scene) {
  const isSong = isSongScene(scene);
  const isDans = isDansScene(scene);
  const entries = (scene.cast || [])
    .filter((c) => c.name && c.role)
    .map((c) => ({
      name: c.name,
      category: classifyOrKeep(c.role, isSong, isDans),
      roleCode: (c.roleCode || '').trim(),
      description: (c.description || '').trim(),
    }));
  return castRoleLabels(entries).map((e) => ({
    name: e.name,
    label: e.roleCode || e.label,
    description: e.description || e.category,
  }));
}

// While Manus's "Revyster kan se roller" is off, revyster (and the GitHub
// mirror) get the anonym/ copies, where every name reads like this.
const REDACTED_ROLE_NAME = 'navn';

function buildRolesBlock(scene, redact = false) {
  const labeled = sceneCastLabels(scene);
  if (!labeled.length) return '';
  const lines = labeled.map((e) => `\\role{${texEscape(e.label)}}[${redact ? REDACTED_ROLE_NAME : texEscape(e.name)}] ${texEscape(e.description)}`);
  return `\\begin{roles}\n${lines.join('\n')}\n\\end{roles}\n\n`;
}

// amsmath/amssymb are loaded unconditionally: this is a math student revue,
// so scriptBody routinely contains real math notation (e.g. \mathbb{R}) that
// plain LaTeX has no macro for. Every other generated document (Aktoversigt,
// Rolleoversigt, Program) loads them too, since titles and the Program's
// Medvirkende/Ordliste are raw LaTeX as well.
function buildSceneTex(scene, prodMeta, redact = false) {
  const envName = isSongScene(scene) ? 'song' : 'sketch';

  let preamble = '';
  preamble += `\\revyname{${texEscape(scene.sourceProduction || prodMeta.name)}}\n`;
  preamble += `\\revyyear{${texEscape(scene.sourceYear || prodMeta.year)}}\n`;
  preamble += `\\version{${texEscape(prodMeta.version)}}\n`;
  if (scene.duration != null && scene.duration !== '') preamble += `\\eta{${texEscape(scene.duration)} minutter}\n`;
  if (scene.status) preamble += `\\status{${texEscape(scene.status)}}\n`;
  // scene.name/title is raw LaTeX, same as writtenBy/melody just below (e.g.
  // "$\chi$-faktor", typed via the Manus tab's title header field) —
  // texEscape-ing it here would corrupt it into literal escaped text
  // instead of compiling. Insert verbatim, same as scriptBody.
  preamble += `\n\\title{${scene.name}}\n`;
  // writtenBy/melody are raw LaTeX straight out of the scene's own real
  // \author{}/\melody{} lines (see extractTexAuthor/extractTexMelody) —
  // already properly escaped by whoever originally wrote the .tex, so
  // texEscape-ing them here would double-escape (e.g. turn a real "\&"
  // into a literal backslash-ampersand on the page). Insert verbatim, same
  // as scriptBody.
  if (scene.writtenBy) preamble += `\\author{${scene.writtenBy}}\n`;
  if (isSongScene(scene) && scene.melody) preamble += `\\melody{${scene.melody}}\n`;

  // The "% matrevy:part=…" lines are for error reporting (findMarker); the
  // manus marker sits directly above scriptBody so its line N is body line
  // N - markerLine.
  return `% matrevy:part=titel
\\documentclass[a4paper,11pt]{article}

\\usepackage{revy}
\\usepackage[utf8]{inputenc}
\\usepackage[T1]{fontenc}
\\usepackage[danish]{babel}
\\usepackage{amsmath,amssymb}

${preamble}
\\begin{document}
\\maketitle

% matrevy:part=roller
${buildRolesBlock(scene, redact)}\\begin{${envName}}
% matrevy:part=manus
${scene.scriptBody}
\\end{${envName}}
\\end{document}
`;
}

// ── Aktoversigt (mirrors RevyTeX's scripts/acts.pl) ─────────────
function formatMinutes(n) {
  return String(Number(n) || 0);
}

function buildAktoversigtTex(actsData, prodMeta) {
  let body = '';
  for (const act of actsData) {
    const total = act.scenes.reduce((sum, s) => sum + (Number(s.duration) || 0), 0);
    body += `\\section*{${texEscape(act.label)} \\small{\\textbf{\\emph{(Tidsestimat: ${formatMinutes(total)} minutter)}}}}\n`;
    body += '\\begin{enumerate}\n';
    for (const s of act.scenes) {
      // Error-reporting marker, see findMarker.
      body += `% matrevy:scene=${s.id}\n`;
      // s.name/title is raw LaTeX, not escaped — see texEscape's own doc
      // comment above.
      body += `  \\item \\textbf{${s.name}}`;
      // s.melody is raw LaTeX straight out of a real \melody{} line (see
      // extractTexMelody) — already properly escaped by whoever wrote the
      // scene's .tex (e.g. "S\&M"), so texEscape-ing it here would
      // double-escape it into a literal backslash. Insert verbatim, same
      // as scriptBody above.
      if (s.melody) body += ` (${s.melody})`;
      body += ` \\\\\n      \\small{\\emph{Tidsestimat: ${formatMinutes(s.duration)} minutter}}\n`;
    }
    body += '\\end{enumerate}\n\n';
  }

  return `\\documentclass[danish]{article}
\\usepackage{revy}
\\usepackage{babel}
\\usepackage[utf8]{inputenc}
\\usepackage[T1]{fontenc}
\\usepackage{amsmath,amssymb}
% The reference Aktoversigt.pdf (old Perl toolchain output) is US Letter
% with ~30mm/26mm side margins from plain \\documentclass{article} defaults
% — but pdfTeX's own default output paper size is driver/install-dependent
% (this machine's TeX Live defaults to A4 when nothing else says otherwise),
% which silently produced a much wider, mismatched page here. Pinning both
% paper size and margin explicitly makes the output reproducible across
% machines instead of inheriting whatever the local install happens to
% default to (same reasoning as Rolleoversigt's explicit geometry call).
% margin bumped up slightly from a plain 1in per feedback ("a bit more, a
% tab's worth"); headsep pulled way in from geometry's ~25pt default so the
% title block (start of the text body) sits right under the date instead of
% a big blank gap below it. top/bottom are set separately from left/right,
% both at half of 1.3in, to match the tightened whitespace top and bottom.
\\usepackage[letterpaper,margin=1.3in,top=0.65in,bottom=0.65in,headheight=14pt,headsep=6pt]{geometry}
\\usepackage{fancyhdr}

\\title{Aktoversigt}
\\version{${texEscape(prodMeta.version)}}
\\revyname{${texEscape(prodMeta.name)}}
\\revyyear{${texEscape(prodMeta.year)}}

\\begin{document}
% revy.sty's own \\ps@revyheadings (its default \\pagestyle, set at the end
% of the .sty) draws a Version/date/title/Side-X-of-Y running header with a
% rule under it on every page — replaced here with a single, undecorated
% "generated on" date in the top-right corner instead, via fancyhdr rather
% than fighting revy.sty's own header macros.
\\pagestyle{fancy}
\\fancyhf{}
\\fancyhead[R]{\\today}
\\renewcommand{\\headrulewidth}{0pt}
\\maketitle

${body}\\end{document}
`;
}

// ── Rolleoversigt (mirrors RevyTeX's scripts/roles.pl) ──────────
// roles.pl builds its rotated-header column list via a Perl/TeX catcode
// trick, since it has to expand a `|`-joined name list at LaTeX-compile
// time. This script already has the actor list as a plain JS array before
// any TeX is emitted, so it just writes one `&\actor{Name}` column header
// per actor directly — same visual result, no macro trickery needed.
function buildRolleoversigtTex(actsData, prodMeta) {
  // Only schedulable scenes (sketches/songs) belong here — see isMediaScene's
  // own doc comment above for why video/bandsang rows are excluded.
  const actsSchedulable = actsData.map((act) => ({
    ...act,
    scenes: act.scenes.filter((s) => !isMediaScene(s)),
  }));

  const actorSet = new Set();
  for (const act of actsSchedulable) {
    for (const s of act.scenes) {
      for (const c of s.cast || []) if (c.name) actorSet.add(c.name);
    }
  }
  const actors = Array.from(actorSet).sort((a, b) => a.localeCompare(b, 'da'));
  const n = actors.length;

  let header = '&Sketch / Navn\n';
  for (const name of actors) header += `&\\actor{${texEscape(name)}}\n`;
  header += '\\\\\\hline\n';

  let body = '';
  for (const act of actsSchedulable) {
    body += `\\multicolumn{${n + 2}}{|l|}{\\textbf{${texEscape(act.label)}}}\\\\\n\\hline\n`;
    act.scenes.forEach((s, i) => {
      const labelByActor = new Map(sceneCastLabels(s).map((e) => [e.name, e.label]));
      body += `% matrevy:scene=${s.id}\n`;
      // s.name/title is raw LaTeX, not escaped — see texEscape's own doc
      // comment above.
      body += `${i + 1} & ${s.name}`;
      for (const name of actors) {
        const label = labelByActor.get(name);
        body += ` & ${label ? texEscape(label) : '\\q'}`;
      }
      body += ' \\\\\n\\hline\n';
    });
  }

  return `\\documentclass[landscape,a3paper]{article}
\\usepackage{revy}
\\usepackage[danish]{babel}
\\usepackage[T1]{fontenc}
\\usepackage[utf8]{inputenc}
\\usepackage{graphicx}
\\usepackage{amsmath,amssymb}
% Symmetric margins on all four sides, with header/footer space zeroed out
% (pagestyle is empty below, so nothing is ever drawn in headsep/footskip) —
% mixing raw \\textwidth/\\textheight/\\headsep overrides with the geometry
% package (the previous approach) left top/bottom asymmetric, since geometry
% doesn't know to rebalance around dimensions set after it loads.
\\usepackage[a3paper,landscape,margin=15mm,headheight=0pt,headsep=0pt,footskip=0pt]{geometry}

\\frenchspacing
\\pagestyle{empty}

% \\enddocument (redefined by revy.sty) unconditionally writes \\@version to
% the .aux file regardless of whether \\maketitle is ever called; \\@version
% has no safe default (unlike \\@revyname/\\@revyyear) and falls back to an
% interactive \\typein prompt, fatal under -interaction=nonstopmode. Setting
% \\version{} here avoids that even though this document never displays it.
\\version{${texEscape(prodMeta.version)}}

\\newcommand{\\q}{\\rule{5.5mm}{0mm}}
\\newcommand{\\actor}[1]{\\rotatebox{90}{#1\\ }}

\\begin{document}
% A page-level \\vfill (even anchored with \\null) is still subject to TeX's
% page-breaker treating it as a near-zero-badness break point, which can
% split the title from the table onto separate pages instead of centering
% them. Wrapping everything in one explicit \\vbox to \\textheight resolves
% the fill glue deterministically inside a single atomic, unbreakable box.
\\vbox to \\textheight{
\\vfil
\\begin{center}
{\\Large ${texEscape(prodMeta.name)} ${texEscape(prodMeta.year)}}\\\\[2mm]
{\\LARGE\\bf Rolleoversigt}\\\\[6mm]

% Scale to fill \\textwidth first (today's behavior); if that would make the
% table taller than the height budget left after the title block (~35mm),
% measure it and rescale by height instead. This keeps a small table (fewer
% scenes) filling the full width like today, while a much larger table (many
% more rows than the current production's 32 scenes) shrinks to fit instead
% of overflowing past the page — correct for any future season's data, with
% no hardcoded size that needs re-tuning by hand. Both calls use the
% *starred* \\resizebox*, which targets total height (\\ht+\\dp) — the
% unstarred form only pins \\ht, silently leaving \\dp (a tabular's last-row
% depth) to scale along uncontrolled, which undershoots our \\ifdim budget.
\\setbox0=\\hbox{\\resizebox*{\\textwidth}{!}{%
\\begin{tabular}{|rl|*{${n}}{@{}c@{}|}}
\\hline
${header}
${body}\\end{tabular}%
}}%
\\ifdim\\dimexpr\\ht0+\\dp0\\relax>\\dimexpr\\textheight-35mm\\relax
\\setbox0=\\hbox{\\resizebox*{!}{\\dimexpr\\textheight-35mm\\relax}{%
\\begin{tabular}{|rl|*{${n}}{@{}c@{}|}}
\\hline
${header}
${body}\\end{tabular}%
}}%
\\fi
% \\box0 alone here relies on \\centering's \\leftskip/\\rightskip glue to
% split the leftover \\textwidth - \\wd0 evenly — confirmed by measuring a
% real compiled page that this does NOT happen reliably for a single boxed
% object mid-paragraph inside this nested \\vbox (it rendered flush against
% the left margin instead, with all the slack pushed to the right). Wrapping
% in \\makebox[\\textwidth]{...} sidesteps that: \\makebox centers its
% content by default via its own self-contained glue, independent of the
% surrounding paragraph's leftskip/rightskip.
\\makebox[\\textwidth]{\\box0}
\\end{center}
\\vfil
}
\\end{document}
`;
}

// ── Program (mirrors the old hand-maintained program.tex, now driven by
// data/program.json's boss-edited Medvirkende/Ordliste/QR-codes plus the
// same act/scene data Aktoversigt.pdf uses) ─────────────────────
// Resolves the front-cover image (this production's own Arkiv cover photo,
// data/archive.json's coverImage for the currentFolder entry) and the
// back-cover image (always the sitewide placeholder, same file archive.js
// itself falls back to when a year has no cover photo — see
// ARCHIVE_PLACEHOLDER_COVER there) — both repo-relative paths, resolved
// before compiling so a missing/empty coverImage never fails the build.
function resolveProgramImages(currentFolder) {
  const PLACEHOLDER = 'archive/_assets/placeholder-cover.jpg';
  const archiveJson = readJson('data/archive.json');
  const entry = (archiveJson.years || []).find((y) => y.folder === currentFolder);
  const coverRel = (entry && entry.coverImage) || PLACEHOLDER;
  return { coverRel, backRel: PLACEHOLDER };
}

// Renders one QR PNG per qrCodes[] entry directly into workDir, from its
// admin-entered `url` — no image is ever uploaded/stored, see save_program's
// own doc comment in server/update-data.php. Entries with an empty/clearly
// invalid url are skipped defensively (already checked server-side, but this
// script also runs against hand-edited data/program.json), returning a
// filename only for the entries that actually got a file written.
async function generateQrFiles(workDir, qrCodes) {
  const QRCode = require('qrcode');
  const filenames = new Map();
  let i = 0;
  for (const qr of qrCodes) {
    if (!qr || typeof qr.url !== 'string' || !/^https?:\/\//i.test(qr.url)) continue;
    const filename = `qr-${i++}.png`;
    await QRCode.toFile(path.join(workDir, filename), qr.url, { type: 'png', width: 600, margin: 1 });
    filenames.set(qr.id, filename);
  }
  return filenames;
}

// Standalone article, no revy.sty (program.tex itself never used it either —
// this is a printed audience programme, not a rehearsal script, so none of
// revy.sty's \role/\begin{sketch}/\maketitle machinery applies). Styled to
// mirror program.tex's own centered/\Huge look, not Aktoversigt.pdf's
// numbered-enumerate/time-estimate style meant for internal rehearsal use.
//
// Escaping: act.label/scene.name/scene.melody are raw, already-valid LaTeX
// straight out of scenes.json (same as buildAktoversigtTex above — a scene's
// title/melody is typed as real LaTeX via the Manus tab, e.g. "$\chi$-faktor"
// or "S\&M"). programData.medvirkende/.ordliste are ALSO raw, already-valid
// LaTeX now — boss-typed through the Program tab's own plain textareas
// (js/manus.js's renderProgramMedvirkendeSection/renderProgramOrdlisteSection,
// mirroring scenes.json's scriptBody box) — so those two are inserted
// verbatim, un-texEscape()'d. This used to be a structured array
// (category/name/note, term/definition) that this function assembled into
// LaTeX itself, alphabetizing ordliste by `term` along the way; with
// free-form LaTeX there's no structured field left to sort by, so both
// content *and* ordering are now entirely the boss's own responsibility,
// same as the original hand-maintained program.tex this feature replaced.
// programData.qrCodes[].label/.url, by contrast, are still plain text typed
// into small structured fields (a URL needs to stay a real URL to generate a
// QR code from) and are ALWAYS run through texEscape() — the opposite
// convention, and easy to get backwards, so don't "fix" one to match the
// other.
// Returns the six sections as SEPARATE standalone LaTeX documents (each with
// its own preamble/\begin{document}/\end{document}) rather than one linear
// .tex — Program.pdf (the plain "Standard" download) and the two booklet
// layouts below need these same six pieces of content in a *different* page
// order, and Medvirkende/Ordliste are open-ended boss-typed LaTeX whose real
// compiled page count can't be known ahead of time. Compiling each section
// on its own (see main(), below) and reassembling the results with pdf-lib
// (composeProgramPdf, below) lets every ordering reuse the exact same
// compiled pages instead of trying to carve page ranges out of one big PDF.
//
// Standard reading order (Program.pdf): front cover, Aktoversigt,
// Medvirkende, Ordliste, QR-koder, back cover.
// Booklet reading order (ProgramHaefte*.pdf, see imposeBooklet below): front
// cover, Aktoversigt, Ordliste, Medvirkende, a run of blank pages, QR-koder,
// back cover — deliberately different from the Standard order. Worked
// backwards from an explicit print-imposition spec: once imposed two-up
// (imposeBooklet's psbook math), this ordering puts Aktoversigt/QR-koder
// facing each other on the sheet nearest the covers and lets Medvirkende
// land as one unbroken spread on the innermost sheet, with the blank run
// (padding out to a multiple of 4 pages) absorbing whatever's left after
// Ordliste — see data/README.md's program.json section. This is a fixed
// template sized for a normal year's Ordliste+Medvirkende fitting on two
// folded A4 sheets (per explicit product decision, not meant to
// auto-rebalance) — if a future year's content grows past that, the fixed
// pairing described above no longer holds and the template needs revisiting
// by hand; imposeBooklet's own padding still keeps the output a foldable
// multiple of 4 pages either way.
//
// Escaping: act.label/scene.name/scene.melody are raw, already-valid LaTeX
// straight out of scenes.json (same as buildAktoversigtTex above — a scene's
// title/melody is typed as real LaTeX via the Manus tab, e.g. "$\chi$-faktor"
// or "S\&M"). programData.medvirkende/.ordliste are ALSO raw, already-valid
// LaTeX now — boss-typed through the Program tab's own plain textareas
// (js/manus.js's renderProgramMedvirkendeSection/renderProgramOrdlisteSection,
// mirroring scenes.json's scriptBody box) — so those two are inserted
// verbatim, un-texEscape()'d. This used to be a structured array
// (category/name/note, term/definition) that this function assembled into
// LaTeX itself, alphabetizing ordliste by `term` along the way; with
// free-form LaTeX there's no structured field left to sort by, so both
// content *and* ordering are now entirely the boss's own responsibility,
// same as the original hand-maintained program.tex this feature replaced.
// programData.qrCodes[].label/.url, by contrast, are still plain text typed
// into small structured fields (a URL needs to stay a real URL to generate a
// QR code from) and are ALWAYS run through texEscape() — the opposite
// convention, and easy to get backwards, so don't "fix" one to match the
// other.
function buildProgramSections(programActs, prodMeta, programData, images) {
  const { coverFile, backFile, qrFiles } = images;

  // Wrapped in a local \baselineskip bump (scoped to this \begin{center}...
  // \end{center} group) so scenes/act headers get noticeably more breathing
  // room than the document's default line spacing — matches the old
  // hand-maintained program.tex, which set the same 20pt around its own
  // Aktoversigt block.
  let aktBody = '\\setlength{\\baselineskip}{20pt}\n';
  for (const act of programActs) {
    aktBody += `\\vskip 18pt\n{\\Large \\bfseries ${texEscape(act.label)}}\n\\vskip 6pt\n`;
    for (const s of act.scenes) {
      aktBody += `% matrevy:scene=${s.id}\n`;
      aktBody += s.name;
      if (s.melody) aktBody += ` (\\emph{${s.melody}})`;
      aktBody += '\\\\\n';
    }
  }

  const medBody = programData.medvirkende;
  const ordBody = programData.ordliste;

  let qrBody = '';
  for (const qr of programData.qrCodes) {
    const file = qrFiles.get(qr.id);
    if (!file) continue;
    qrBody += `% matrevy:qr=${qr.id}\n`;
    qrBody += `\\vspace*{\\fill}\n\\huge{${texEscape(qr.label)}}\\\\\n\\vspace{10mm}\n\\includegraphics[width=9cm]{${file}}\\\\\n\\vspace*{\\fill}\n`;
  }

  const sectionBodies = {
    frontCover: `% Front cover
\\begin{center}
\\vspace*{\\fill}
\\includegraphics[width=\\textwidth]{${coverFile}}
\\vspace*{\\fill}
\\end{center}`,

    aktoversigt: `% Aktoversigt
\\begin{center}
{\\Huge Aktoversigt}
\\end{center}
\\begin{center}
${aktBody}\\end{center}`,

    medvirkende: `% Medvirkende
\\begin{center}
{\\Huge Medvirkende}
\\end{center}
\\begin{multicols}{2}
% matrevy:part=medvirkende
${medBody}
\\end{multicols}`,

    ordliste: `% Ordliste
\\begin{center}
{\\Huge Ordliste}
\\end{center}
\\begin{multicols}{2}
\\noindent
% matrevy:part=ordliste
${ordBody}
\\end{multicols}`,

    qrKoder: `% QR-koder
\\begin{center}
${qrBody}\\end{center}`,

    backCover: `% Back cover
\\begin{center}
\\vspace*{\\fill}
\\includegraphics[width=0.6\\textwidth]{${backFile}}
\\vspace*{\\fill}
\\end{center}`,
  };

  const preamble = `\\documentclass[a4paper,12pt]{article}
\\usepackage[a4paper, hmargin=2cm, vmargin=1cm]{geometry}
\\usepackage[danish]{babel}
\\usepackage[utf8]{inputenc}
\\usepackage[T1]{fontenc}
\\usepackage{graphicx}
\\usepackage{multicol}
\\usepackage{soul}
\\usepackage{amsmath,amssymb}
\\newcommand{\\arb}[1]{\\textbf{#1}\\\\}
\\setlength{\\parindent}{0pt}
\\pagestyle{empty}
`;

  const sections = {};
  for (const [key, sectionBody] of Object.entries(sectionBodies)) {
    sections[key] = `${preamble}
\\begin{document}

${sectionBody}

\\end{document}
`;
  }
  return sections;
}

// Reassembles already-compiled section PDFs (raw bytes, keyed however the
// caller likes) into one PDF, in the given order, via pdf-lib. Each part is
// either `{bytes}` (embeds every page of that section) or `{blank: true}`
// (inserts one blank page sized to `pageSize`, an [width, height] pair) —
// used both for Program.pdf's plain section order and for the booklet
// source's reordered-and-padded-to-a-multiple-of-4 order (see
// buildProgramSections' own doc comment above and main(), below).
async function composeProgramPdf(pageSize, parts) {
  const { PDFDocument } = require('pdf-lib');
  const outDoc = await PDFDocument.create();
  for (const part of parts) {
    if (part.blank) {
      // A page added via addPage() with nothing drawn on it has no
      // /Contents stream at all — harmless as a final PDF page, but
      // imposeBooklet's own embedPdf() (pdf-lib) refuses to embed a page
      // with no Contents ("Can't embed page with missing Contents"), so
      // this draws one fully transparent, zero-size rectangle purely to
      // give the page a (no-op) content stream.
      const blankPage = outDoc.addPage(pageSize);
      blankPage.drawRectangle({ x: 0, y: 0, width: 0, height: 0, opacity: 0 });
      continue;
    }
    const srcDoc = await PDFDocument.load(part.bytes);
    const copiedPages = await outDoc.copyPages(srcDoc, srcDoc.getPageIndices());
    for (const page of copiedPages) outDoc.addPage(page);
  }
  return outDoc.save();
}

// Real print imposition: takes an already-assembled reading-order PDF (a
// multiple of 4 pages — see composeProgramPdf's blank-padding above) and
// lays its pages two-up onto landscape A4 sheets in saddle-stitch booklet
// order, so that printing double-sided and folding the stack once down the
// middle reproduces that reading order (page 1 on the front cover, the last
// page on the back cover, etc.) — the classic psbook/pdfbook algorithm.
// `flip` picks which physical duplex-printing convention the output is
// built for — home/office printers disagree on which edge they flip a sheet
// around between sides, and there's no way to detect that from here, so
// this offers both and lets whoever's printing pick whichever comes out
// right-side-up on their own printer: 'vertical' (the default) leaves every
// page upright; 'horizontal' rotates every back side 180° to compensate for
// a printer that flips the other way. Page count is still defensively
// padded to a multiple of 4 here too (Math.max/Math.ceil below) in case a
// caller ever passes an unpadded PDF directly — for a caller that already
// pads via composeProgramPdf this is just a no-op.
async function imposeBooklet(sourcePdfBytes, flip = 'vertical') {
  const { PDFDocument, degrees } = require('pdf-lib');
  const srcDoc = await PDFDocument.load(sourcePdfBytes);
  const pageCount = srcDoc.getPageCount();
  const totalPages = Math.max(4, Math.ceil(pageCount / 4) * 4);

  const outDoc = await PDFDocument.create();
  const embeddedPages = await outDoc.embedPdf(sourcePdfBytes, Array.from({ length: pageCount }, (_, i) => i));
  // 1-indexed lookup matching the imposition formula below; out-of-range
  // (padding) slots resolve to null and are simply left blank.
  const embeddedAt = (pageNum) => (pageNum >= 1 && pageNum <= pageCount ? embeddedPages[pageNum - 1] : null);

  // Landscape A4: swap portrait width/height, split into two equal halves.
  const [firstSrcPage] = srcDoc.getPages();
  const { width: portraitW, height: portraitH } = firstSrcPage.getSize();
  const sheetW = portraitH;
  const sheetH = portraitW;
  const halfW = sheetW / 2;

  const drawHalf = (page, embedded, xOffset) => {
    if (!embedded) return; // padding slot — leave blank
    const scale = Math.min(halfW / embedded.width, sheetH / embedded.height);
    const w = embedded.width * scale;
    const h = embedded.height * scale;
    page.drawPage(embedded, { x: xOffset + (halfW - w) / 2, y: (sheetH - h) / 2, width: w, height: h });
  };

  const sheets = totalPages / 4;
  for (let s = 0; s < sheets; s++) {
    const front = outDoc.addPage([sheetW, sheetH]);
    drawHalf(front, embeddedAt(totalPages - 2 * s), 0);
    drawHalf(front, embeddedAt(2 * s + 1), halfW);

    const back = outDoc.addPage([sheetW, sheetH]);
    drawHalf(back, embeddedAt(2 * s + 2), 0);
    drawHalf(back, embeddedAt(totalPages - 2 * s - 1), halfW);
    if (flip === 'horizontal') back.setRotation(degrees(180));
  }

  return outDoc.save();
}

// ── Compiling ────────────────────────────────────────────────
function checkPdflatexAvailable() {
  const result = spawnSync('pdflatex', ['--version'], { encoding: 'utf8' });
  if (result.error) {
    throw new Error(
      'pdflatex was not found on PATH. This script needs a local TeX Live/MacTeX ' +
      'install — see the header comment in scripts/generate-pdfs.js.'
    );
  }
}

// Runs pdflatex twice in `workDir` (revy.sty's own header comment: "the text
// must be LaTeX'ed twice to get the references right" — the page-count
// cross-reference needs the second pass). Returns the compiled PDF's path.
// A failure throws a LatexError carrying the parsed log (parseLatexLog), so
// main() can report which document/scene/line broke (buildErrorEntry).
// A manuscript can loop forever, which would block every embed after it, so
// each pass is killed after TEX_TIMEOUT_MS (a normal one takes seconds).
const TEX_TIMEOUT_MS = Number(process.env.TEX_TIMEOUT_MS) || 60 * 1000;

function compileTex(workDir, texFileName) {
  fs.mkdirSync(workDir, { recursive: true });
  fs.copyFileSync(REVY_STY, path.join(workDir, 'revy.sty'));
  for (let pass = 1; pass <= 2; pass++) {
    const result = spawnSync('pdflatex', ['-interaction=nonstopmode', '-halt-on-error', texFileName], {
      cwd: workDir,
      encoding: 'utf8',
      timeout: TEX_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      // TeX wraps log lines at 79 chars by default, which would cut the
      // "l.<N> …" context line (and long messages) in half.
      env: { ...process.env, max_print_line: '10000', error_line: '254', half_error_line: '238' },
    });
    if (result.status !== 0) {
      const logPath = path.join(workDir, texFileName.replace(/\.tex$/, '.log'));
      const log = fs.existsSync(logPath)
        ? fs.readFileSync(logPath, 'latin1')
        : (result.stdout || '') + (result.stderr || '');
      const timedOut = Boolean(result.error && result.error.code === 'ETIMEDOUT');
      throw new LatexError(texFileName, pass, log, timedOut
        ? `LaTeX blev ikke færdig inden for ${Math.round(TEX_TIMEOUT_MS / 1000)} sekunder og blev stoppet (måske en uendelig løkke i manuskriptet)`
        : null);
    }
  }
  return path.join(workDir, texFileName.replace(/\.tex$/, '.pdf'));
}

// ── Build status & error reporting ──────────────────────────
// The Manus page polls this file (via update-data.php's manus_pdf_status)
// to learn when a run started, finished, or failed and why. On web-1 it
// lives in /data/site/generated (PDF_STATUS_FILE, set in
// server/Dockerfile.worker), which isn't web-served; locally it defaults to
// the repo root (gitignored).
const STATUS_FILE = process.env.PDF_STATUS_FILE || root('.pdf-status.json');

function writeStatus(status) {
  try {
    fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
    const tmp = `${STATUS_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(status, null, 2), 'utf8');
    fs.renameSync(tmp, STATUS_FILE);
  } catch (e) {
    console.error(`Could not write ${STATUS_FILE}: ${e.message}`);
  }
}

class LatexError extends Error {
  // `message` replaces the log's own (a killed run has no error in its log).
  constructor(texFileName, pass, log, message = null) {
    const parsed = parseLatexLog(log);
    if (message) parsed.message = message;
    super(`pdflatex failed (pass ${pass}) compiling ${texFileName}: ${parsed.message}`);
    this.latex = parsed;
  }
}

// Pulls the first "! …" error out of a pdflatex log: its message (LaTeX
// errors continue on indented lines, e.g. "Unicode character Λ (U+039B)
// / not set up for use with LaTeX."), the "l.<N> <text read so far>" line
// number + text, and the log's tail for the page's "Vis LaTeX-log".
function parseLatexLog(log) {
  const lines = String(log).replace(/\r/g, '').split('\n');
  // The log is read as latin1 so a byte never breaks decoding; turn it back
  // into UTF-8 text for display.
  const utf8 = (s) => Buffer.from(s, 'latin1').toString('utf8');
  const start = lines.findIndex((l) => l.startsWith('! '));
  const tail = utf8(lines.slice(Math.max(0, (start === -1 ? lines.length : start) - 20), start === -1 ? undefined : start + 25).join('\n'));
  if (start === -1) return { message: 'Ukendt LaTeX-fejl (ingen fejlbesked i loggen)', line: null, context: '', logTail: tail.slice(-4000) };

  const messageParts = [lines[start].slice(2).trim()];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || /^(See the LaTeX manual|Type  H <return>|l\.\d+|<[^>]*>|\.\.\.)/.test(l.trim())) break;
    messageParts.push(l.trim());
  }
  let message = utf8(messageParts.join(' ')).replace(/^LaTeX Error:\s*/, '');

  let line = null;
  let context = '';
  for (let i = start + 1; i < Math.min(lines.length, start + 40); i++) {
    const m = lines[i].match(/^l\.(\d+) ?(.*)$/);
    if (!m) continue;
    line = Number(m[1]);
    const after = (lines[i + 1] || '').trim();
    context = utf8((m[2] + (after ? ' ' + after : '')).trim());
    break;
  }
  return { message, line, context, logTail: tail.slice(-4000) };
}

// The .tex builders put "% matrevy:<key>=<value>" comment lines in front of
// each scene (overview documents) or each part of a scene document — LaTeX
// ignores them, and walking back from an error's line to the nearest one
// tells which scene/part the line belongs to.
function findMarker(texSource, lineNo) {
  const lines = texSource.split('\n');
  for (let i = Math.min(lineNo, lines.length) - 1; i >= 0; i--) {
    const m = lines[i].match(/^\s*% matrevy:(\w+)=(.*)$/);
    if (m) return { key: m[1], value: m[2].trim(), line: i + 1 };
  }
  return null;
}

// The archived per-scene .tex is stored without markers: the Manus page
// re-imports a body from it (extractTexScriptBody), and the unchanged-scene
// check compares against it.
function stripMarkers(texSource) {
  return texSource.replace(/^% matrevy:\w+=.*\n/gm, '');
}

// "Unicode character Λ (U+039B)" → "Λ".
function unicodeCharOf(message) {
  const m = String(message).match(/Unicode character (.+?) \(U\+[0-9A-F]+\)/i);
  return m ? m[1] : null;
}

// Where in a scene's own data `ch` occurs, as {part, field?, line?} — used
// to name the exact field for a Unicode error, which pdflatex reports where
// the text is *typeset* (e.g. \maketitle for \title{}), not where it's set.
function findCharInScene(scene, ch) {
  if (String(scene.name || '').includes(ch)) return { part: 'titel', field: 'title' };
  if (String(scene.writtenBy || '').includes(ch)) return { part: 'titel', field: 'author' };
  if (String(scene.melody || '').includes(ch)) return { part: 'titel', field: 'melody' };
  if ((scene.cast || []).some((c) => [c.name, c.roleCode, c.description].some((v) => String(v || '').includes(ch)))) {
    return { part: 'roller' };
  }
  const bodyLines = String(scene.scriptBody || '').split('\n');
  const idx = bodyLines.findIndex((l) => l.includes(ch));
  if (idx !== -1) return { part: 'manus', line: idx + 1 };
  return null;
}

function sceneErrorFields(scene, act) {
  return {
    sceneId: scene.id || '',
    sceneUid: scene.uid || '',
    sceneName: scene.name || '',
    actLabel: (act && act.label) || '',
  };
}

// For a title/author/melody error the field's own text is what the page
// should show — the generated line it broke on (\maketitle, a table row)
// means nothing to whoever typed it.
const SCENE_FIELD_KEYS = { title: 'name', author: 'writtenBy', melody: 'melody' };
function setFieldValue(entry, scene) {
  if (entry.field && SCENE_FIELD_KEYS[entry.field]) entry.fieldValue = String(scene[SCENE_FIELD_KEYS[entry.field]] || '');
}

// Turns a failed compile into one entry of the status file's `errors`.
// ctx: {document, label, texSource} plus, by kind —
//   scene document:      {scene, act}
//   overview document:   {scenes: [{scene, act}]} (Aktoversigt/Rolleoversigt/
//                        Program's Aktoversigt; markers are scene=<id>)
//   Program text section: {programPart: 'medvirkende'|'ordliste'|'qr', qrCodes?}
function buildErrorEntry(err, ctx) {
  const entry = { document: ctx.document, documentLabel: ctx.label };
  if (!err || !err.latex) {
    entry.message = String((err && err.message) || err);
    return entry;
  }
  const { message, line, context, logTail } = err.latex;
  Object.assign(entry, { message, texLine: line, context, log: logTail });
  const ch = unicodeCharOf(message);
  if (ch) entry.char = ch;
  const texLines = (ctx.texSource || '').split('\n');
  if (line && texLines[line - 1] !== undefined) entry.sourceLine = texLines[line - 1].trim();
  const marker = line ? findMarker(ctx.texSource || '', line) : null;

  if (ctx.scene) {
    Object.assign(entry, sceneErrorFields(ctx.scene, ctx.act));
    const found = ch ? findCharInScene(ctx.scene, ch) : null;
    if (marker && marker.key === 'part') entry.part = marker.value;
    if (entry.part === 'manus' && marker) {
      const bodyLineCount = String(ctx.scene.scriptBody || '').split('\n').length;
      // An error reported on \end{sketch}/\end{song} (an unclosed group or
      // environment) lands past the body — point at its last line.
      entry.partLine = Math.max(1, Math.min(line - marker.line, bodyLineCount));
      if (line - marker.line > bodyLineCount) entry.atEnd = true;
      entry.sourceLine = (String(ctx.scene.scriptBody || '').split('\n')[entry.partLine - 1] || '').trim();
    } else if (found) {
      entry.part = found.part;
      if (found.field) entry.field = found.field;
      if (found.line) entry.partLine = found.line;
    }
    setFieldValue(entry, ctx.scene);
    return entry;
  }

  if (ctx.scenes) {
    // A Unicode error names the character, so search for it (Rolleoversigt
    // typesets its table inside \resizebox, whose whole argument is read
    // before typesetting — the reported line is then the box's end, not the
    // scene's row). Otherwise trust the nearest scene marker.
    let hit = null;
    if (ch) {
      for (const { scene, act } of ctx.scenes) {
        const where = findCharInScene(scene, ch);
        if (where && where.part !== 'manus') { hit = { scene, act, where }; break; }
      }
    }
    if (!hit && marker && marker.key === 'scene') {
      const match = ctx.scenes.find(({ scene }) => scene.id === marker.value);
      if (match) hit = { ...match, where: null };
    }
    if (hit) {
      Object.assign(entry, sceneErrorFields(hit.scene, hit.act));
      entry.part = hit.where ? hit.where.part : 'titel';
      if (hit.where && hit.where.field) entry.field = hit.where.field;
      setFieldValue(entry, hit.scene);
    }
    return entry;
  }

  if (ctx.programPart) {
    entry.part = ctx.programPart;
    if (ctx.programPart === 'qr') {
      if (marker && marker.key === 'qr') {
        const qr = (ctx.qrCodes || []).find((q) => String(q.id) === marker.value);
        if (qr) entry.qrLabel = qr.label || '';
      }
    } else if (marker && marker.key === 'part') {
      const text = String(ctx.programText || '');
      const count = text.split('\n').length;
      entry.partLine = Math.max(1, Math.min(line - marker.line, count));
      if (line - marker.line > count) entry.atEnd = true;
      entry.sourceLine = (text.split('\n')[entry.partLine - 1] || '').trim();
    }
  }
  return entry;
}

function writeAndCompile(workDirName, texFileName, texSource) {
  const workDir = path.join(BUILD_DIR, workDirName);
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, texFileName), texSource, 'utf8');
  return compileTex(workDir, texFileName);
}

function copyToRepo(builtPdfPath, repoRelativeOut) {
  const dest = root(repoRelativeOut);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(builtPdfPath, dest);
  return dest;
}

function writeTextToRepo(text, repoRelativeOut) {
  const dest = root(repoRelativeOut);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text, 'utf8');
  return dest;
}

function writeBytesToRepo(bytes, repoRelativeOut) {
  const dest = root(repoRelativeOut);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, bytes);
  return dest;
}

// ── Manuskript: merge every per-scene PDF behind a title page ───
// Mirrors RevyTeX's manus.pl (which used Perl's PDF::API2) — approximate,
// not pixel-exact tab/bookmark fidelity for v1 (see the plan's noted
// deferred scope). Shared by both the full manus.pdf (no filter, no
// name) and each per-actor manuscript (buildActorManuskripts, below) — a
// scene filter and a personalized name are the only things that differ
// between the two. The old "Skuespiller: ____" blank-line/label was dropped
// per feedback: the master copy doesn't need a name line at all, and an
// individual copy just gets the actor's own name centered under the title
// instead of a labeled fill-in line.
async function buildManuskriptPdf(actsData, prodMeta, scenePdfPaths, outPath, opts = {}) {
  const { skuespillerName = '', sceneFilter = () => true, aktoversigtPdfPath = '' } = opts;
  const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
  const out = await PDFDocument.create();

  const boldFont = await out.embedFont(StandardFonts.HelveticaBold);
  const font = await out.embedFont(StandardFonts.Helvetica);
  const titlePage = out.addPage([595.28, 841.89]); // A4
  const { width, height } = titlePage.getSize();
  const title = 'Manuskript';
  const subtitle = `${prodMeta.name} ${prodMeta.year}`;
  const titleSize = 36;
  const subtitleSize = 18;
  const nameSize = 18;
  titlePage.drawText(title, {
    x: width / 2 - boldFont.widthOfTextAtSize(title, titleSize) / 2,
    y: height / 2 + 60,
    size: titleSize,
    font: boldFont,
    color: rgb(0, 0, 0),
  });
  titlePage.drawText(subtitle, {
    x: width / 2 - font.widthOfTextAtSize(subtitle, subtitleSize) / 2,
    y: height / 2 + 20,
    size: subtitleSize,
    font,
    color: rgb(0.2, 0.2, 0.2),
  });
  if (skuespillerName) {
    titlePage.drawText(skuespillerName, {
      x: width / 2 - boldFont.widthOfTextAtSize(skuespillerName, nameSize) / 2,
      y: height / 2 - 20,
      size: nameSize,
      font: boldFont,
      color: rgb(0, 0, 0),
    });
  }

  // The master manus.pdf gets the just-compiled Aktoversigt spliced in
  // right after the title page, ahead of the per-scene scripts (per explicit
  // request) — individual/Sangboss manuscripts don't pass this option, so
  // they stay title-page-then-scripts as before.
  if (aktoversigtPdfPath) {
    const bytes = fs.readFileSync(aktoversigtPdfPath);
    const src = await PDFDocument.load(bytes);
    const pages = await out.copyPages(src, src.getPageIndices());
    for (const p of pages) out.addPage(p);
  }

  for (const act of actsData) {
    for (const scene of act.scenes) {
      if (!sceneFilter(scene)) continue;
      const pdfPath = scenePdfPaths.get(scene.id);
      if (!pdfPath) continue;
      const bytes = fs.readFileSync(pdfPath);
      const src = await PDFDocument.load(bytes);
      const pages = await out.copyPages(src, src.getPageIndices());
      for (const p of pages) out.addPage(p);
    }
  }

  const outBytes = await out.save();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, outBytes);
}

// ── Placeholder names ───────────────────────────────────────
// A roster entry like "Skuespiller" or "Danser 2" stands in for a role
// nobody is cast in yet, so it gets no personal manuscript. Set explicitly
// per entry from Manus's Cast list (`placeholder: true|false`); without
// that, the built-in list below decides. Duplicated verbatim in
// js/manus.js and js/schedule.js (and koordinator.js's roster filter).
const CAST_PLACEHOLDER_RE = /^(skuespiller|danser|sanger|rapper|revyst|statist|statister|ninja|kor|korsanger|tba|nn|\?+)(\s*\d+)?$/i;
function castIsPlaceholder(entry) {
  if (!entry) return false;
  if (typeof entry.placeholder === 'boolean') return entry.placeholder;
  return CAST_PLACEHOLDER_RE.test(String(entry.name || '').trim());
}

// ── Individual manuscripts: one per cast.json roster entry ──────
// Placeholders (castIsPlaceholder) are skipped.
// Same merge helper as the master manus.pdf, filtered to only the
// scenes that actor is cast in (in act order) and with their name centered
// on the title page. Only written for someone with at least one compiled
// scene — an empty manuscript (just a title page) is left out — and any
// other PDF in manuskripter/ (someone since removed from every scene, or
// from the roster) is deleted, so the folder matches the current casting.
// Returns the written paths' set so the Sangboss pass can add its own
// before the cleanup runs.
async function buildActorManuskripts(actsData, prodMeta, scenePdfPaths, castRoster, currentFolder) {
  const written = new Set();
  for (const person of castRoster) {
    if (castIsPlaceholder(person)) continue;
    const name = person.name;
    const sceneFilter = (scene) => (scene.cast || []).some((c) => c.name === name);
    if (!manuskriptHasScenes(actsData, scenePdfPaths, sceneFilter)) continue;
    const outPath = root(`archive/${currentFolder}/manuskripter/${slugify(name)}.pdf`);
    await buildManuskriptPdf(actsData, prodMeta, scenePdfPaths, outPath, {
      skuespillerName: name,
      sceneFilter,
    });
    written.add(outPath);
  }
  return written;
}

function manuskriptHasScenes(actsData, scenePdfPaths, sceneFilter) {
  return actsData.some((act) => act.scenes.some((scene) => sceneFilter(scene) && scenePdfPaths.has(scene.id)));
}

// Deletes every manuskripter/*.pdf this run didn't write.
function removeStaleManuskripts(currentFolder, written) {
  const dir = root(`archive/${currentFolder}/manuskripter`);
  if (!fs.existsSync(dir)) return;
  for (const file of fs.readdirSync(dir)) {
    const abs = path.join(dir, file);
    if (!file.toLowerCase().endsWith('.pdf') || written.has(abs)) continue;
    console.log(`  Removing empty/stale manuscript ${file}`);
    fs.unlinkSync(abs);
  }
}

// Deletes every file under anonym/ this run didn't write (scenes since
// removed or renamed).
function removeStaleAnonym(currentFolder, written) {
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (!written.has(abs)) {
        console.log(`  Removing stale anonym/${path.relative(root(`archive/${currentFolder}/anonym`), abs)}`);
        fs.unlinkSync(abs);
      }
    }
  };
  walk(root(`archive/${currentFolder}/anonym`));
}

// ── Sangboss: a fixed pseudo-person, not a cast.json roster entry, whose
// manuscript is every song scene regardless of cast — used by whoever is
// responsible for the singers, not for a specific actor's own scenes.
// Like the per-actor ones, skipped when there's no song to put in it.
async function buildSangbossManuskript(actsData, prodMeta, scenePdfPaths, currentFolder) {
  const sceneFilter = (scene) => isSongScene(scene);
  if (!manuskriptHasScenes(actsData, scenePdfPaths, sceneFilter)) return null;
  const outPath = root(`archive/${currentFolder}/manuskripter/${slugify('Sangboss')}.pdf`);
  await buildManuskriptPdf(actsData, prodMeta, scenePdfPaths, outPath, {
    skuespillerName: 'Sangboss',
    sceneFilter,
  });
  return outPath;
}

// ── Main ─────────────────────────────────────────────────────
// scenes.json's "production" bakes the year into the same string (e.g.
// "Matematikrevyen 2026") — revy.sty's \maketitle prints \revyname{} and
// \revyyear{} side by side, so the year must be split back out here or
// every title page prints it twice ("Matematikrevyen 2026 2026"). Shared
// with scripts/custom-aktoversigt.js.
function buildProdMeta(scenesJson) {
  const productionStr = String(scenesJson.production || '');
  const yearMatch = productionStr.match(/\d{4}/);
  return {
    name: productionStr.replace(/\s*\d{4}\s*/, ' ').trim() || 'Matematikrevyen',
    year: yearMatch ? yearMatch[0] : String(new Date().getFullYear()),
    version: scenesJson.version || new Date().toISOString().slice(0, 10),
  };
}

// Backfills each scene's writtenBy/melody from its own sourceTex (see
// extractTexAuthor/extractTexMelody's comments), in place.
function backfillTexMeta(acts) {
  for (const act of acts) {
    for (const scene of act.scenes) {
      if (!scene.sourceTex) continue;
      const texPath = root(scene.sourceTex);
      if (!fs.existsSync(texPath)) continue;
      const texSource = fs.readFileSync(texPath, 'utf8');
      if (!scene.writtenBy) {
        const author = extractTexAuthor(texSource);
        if (author) scene.writtenBy = author;
      }
      if (!scene.melody) {
        const melody = extractTexMelody(texSource);
        if (melody) scene.melody = melody;
      }
    }
  }
}

// A scene's permanent key, same rule as js/manus.js's manusSceneUid (scenes
// saved before uids existed get one derived from their id).
function sceneUid(scene) {
  return scene.uid || `id:${scene.id}`;
}

// Whether a scene is printed in Program.pdf's Aktoversigt: program.json's
// sceneOverrides (Manus's Program tab, "Scener i programmet") stores only
// the scenes that differ from the default, which is every act but the
// Ekstranumre act ("E"). Copied in js/manus.js (programSceneIncluded).
function programIncludesScene(programJson, act, scene) {
  const overrides = programJson && programJson.sceneOverrides;
  const value = overrides && typeof overrides === 'object' && !Array.isArray(overrides)
    ? overrides[sceneUid(scene)]
    : undefined;
  return typeof value === 'boolean' ? value : act.act !== 'E';
}

async function main() {
  checkPdflatexAvailable();

  const scenesJson = readJson('data/scenes.json');
  const castJson = readJson('data/cast.json');
  const configJson = readJson('data/config.json');
  const currentFolder = configJson.currentProductionFolder;

  const prodMeta = buildProdMeta(scenesJson);

  fs.rmSync(BUILD_DIR, { recursive: true, force: true });

  console.log(`Building for ${prodMeta.name} ${prodMeta.year} (production folder: ${currentFolder})`);

  // manus.js stashes still-unplaced video/bandsang rows (created via the
  // "Videoer & Bandsange" card but not yet dragged into a real act) under a
  // reserved 'pool' pseudo-act (MANUS_POOL_ACT_CODE there) purely so a Gem
  // click never silently drops them — see manusBuildActsPayload's own
  // comment. They aren't actually part of the show yet, so every printed
  // deliverable below (Aktoversigt/Rolleoversigt/Manuskript/individual
  // manuscripts/per-scene PDFs) must skip that act entirely, exactly as it
  // already skips a pool sketch/song submission that hasn't been placed.
  const realActs = scenesJson.acts.filter((act) => act.act !== 'pool');

  // Before Aktoversigt and the per-scene .tex rebuild (step 1 below) read
  // scene.writtenBy/melody.
  backfillTexMeta(realActs);

  // Every compile below records its failure in `errors` and carries on, so
  // one run reports every broken scene/document at once. Only the merge
  // steps (manus.pdf, manuskripter/, the Program PDFs) wait for a clean
  // compile, so they never mix old and new pages.
  const errors = [];

  // 1) One PDF per sketch/song scene with actual script text. Skipped
  // (no pdflatex spawn at all) when the freshly-composed .tex is
  // byte-identical to what's already archived at deriveSourceTexPath and
  // that scene's PDF already exists on disk — the dominant real workflow is
  // "edit one scene, click Generér", so this turns an always-full-32-scene
  // rebuild into a handful of actual compiles. Note prodMeta.version (baked
  // into every scene's \version{} line via buildSceneTex) is re-stamped to
  // today's date on every manus save, so this cache only holds within the
  // same day — acceptable, since same-day re-generates are the common case.
  //
  // Every scene is also built redacted (buildSceneTex's `redact`, names
  // read "navn") into archive/<folder>/anonym/, for revyster and the GitHub
  // mirror while "Revyster kan se roller" is off. Built every run, whatever
  // the toggle, so flipping it never needs a regeneration; the same cache
  // applies, and a scene without roles just gets a copy of its real PDF.
  const scenePdfPaths = new Map();
  const anonymPdfPaths = new Map();
  const anonymWritten = new Set();
  for (const act of realActs) {
    for (const scene of act.scenes) {
      if (!hasScript(scene)) continue;
      const slug = slugify(scene.name) || scene.id;
      const markedTex = buildSceneTex(scene, prodMeta);
      const tex = stripMarkers(markedTex);
      const destRel = deriveSourcePdfPath(scene, currentFolder);
      const texRel = deriveSourceTexPath(scene, currentFolder);
      const destAbs = root(destRel);
      const texAbs = root(texRel);
      const unchanged = fs.existsSync(destAbs) && fs.existsSync(texAbs)
        && fs.readFileSync(texAbs, 'utf8') === tex;
      if (unchanged) {
        console.log(`  Skipping scene "${scene.name}" (unchanged)`);
        scenePdfPaths.set(scene.id, destAbs);
        continue;
      }
      console.log(`  Compiling scene "${scene.name}"...`);
      let builtPdf;
      try {
        builtPdf = writeAndCompile(`scene-${slug}`, `${slug}.tex`, markedTex);
      } catch (err) {
        console.error(`  FAILED: scene "${scene.name}": ${err.message}`);
        errors.push(buildErrorEntry(err, { document: 'scene', label: scene.name, texSource: markedTex, scene, act }));
        continue;
      }
      const dest = copyToRepo(builtPdf, destRel);
      scenePdfPaths.set(scene.id, dest);
      // Persist the exact composed .tex that was just compiled (minus the
      // error-reporting markers) so the archived source matches the
      // archived PDF.
      writeTextToRepo(tex, texRel);
    }
  }

  // 1b) The redacted twins, for every scene whose real PDF exists.
  for (const act of realActs) {
    for (const scene of act.scenes) {
      const realPdf = scenePdfPaths.get(scene.id);
      if (!realPdf) continue;
      const slug = slugify(scene.name) || scene.id;
      const markedTex = buildSceneTex(scene, prodMeta, true);
      const tex = stripMarkers(markedTex);
      const pdfRel = anonymPath(deriveSourcePdfPath(scene, currentFolder), scene, currentFolder);
      const texRel = anonymPath(deriveSourceTexPath(scene, currentFolder), scene, currentFolder);
      const pdfAbs = root(pdfRel);
      const texAbs = root(texRel);
      anonymWritten.add(pdfAbs);
      anonymWritten.add(texAbs);
      const unchanged = fs.existsSync(pdfAbs) && fs.existsSync(texAbs)
        && fs.readFileSync(texAbs, 'utf8') === tex;
      if (unchanged) {
        anonymPdfPaths.set(scene.id, pdfAbs);
        continue;
      }
      if (buildRolesBlock(scene, true) === buildRolesBlock(scene)) {
        // No names to hide: the real PDF is already the redacted one.
        copyToRepo(realPdf, pdfRel);
      } else {
        console.log(`  Compiling scene "${scene.name}" (anonym)...`);
        try {
          copyToRepo(writeAndCompile(`anonym-${slug}`, `${slug}.tex`, markedTex), pdfRel);
        } catch (err) {
          console.error(`  FAILED: scene "${scene.name}" (anonym): ${err.message}`);
          errors.push(buildErrorEntry(err, { document: 'scene', label: `${scene.name} (anonym)`, texSource: markedTex, scene, act }));
          continue;
        }
      }
      anonymPdfPaths.set(scene.id, pdfAbs);
      writeTextToRepo(tex, texRel);
    }
  }

  const sceneList = (acts) => acts.flatMap((act) => act.scenes.map((scene) => ({ scene, act })));

  // 2) Aktoversigt.
  console.log('  Compiling Aktoversigt...');
  const aktTex = buildAktoversigtTex(realActs, prodMeta);
  let aktPdf = null;
  try {
    aktPdf = writeAndCompile('aktoversigt', 'Aktoversigt.tex', aktTex);
    copyToRepo(aktPdf, `archive/${currentFolder}/Aktoversigt.pdf`);
  } catch (err) {
    console.error(`  FAILED: Aktoversigt: ${err.message}`);
    errors.push(buildErrorEntry(err, { document: 'aktoversigt', label: 'Aktoversigt', texSource: aktTex, scenes: sceneList(realActs) }));
  }

  // 3) Rolleoversigt.
  console.log('  Compiling Rolleoversigt...');
  const roleTex = buildRolleoversigtTex(realActs, prodMeta);
  try {
    const rolePdf = writeAndCompile('rolleoversigt', 'Rolleoversigt.tex', roleTex);
    copyToRepo(rolePdf, `archive/${currentFolder}/Rolleoversigt.pdf`);
  } catch (err) {
    console.error(`  FAILED: Rolleoversigt: ${err.message}`);
    const schedulable = realActs.map((act) => ({ ...act, scenes: act.scenes.filter((s) => !isMediaScene(s)) }));
    errors.push(buildErrorEntry(err, { document: 'rolleoversigt', label: 'Rolleoversigt', texSource: roleTex, scenes: sceneList(schedulable) }));
  }

  // 4) Program sections — self-hosted printed audience programme booklet
  // (Manus page's "Program" tab). Only compiled here; assembled in step 7
  // once everything compiled. data/program.json is optional (no admin save
  // yet) — skip gracefully rather than fail the whole run, same bootstrap
  // posture as Budget's "no active budget" state (see CLAUDE.md). The
  // Aktoversigt section lists the scenes picked under the Program tab's
  // "Scener i programmet" (programIncludesScene: by default every act but
  // Ekstranumre, unlike the internal Aktoversigt.pdf above, which includes
  // it); an act with no picked scene is left out entirely.
  const programJsonPath = root('data/program.json');
  let sectionBytes = null;
  if (!fs.existsSync(programJsonPath)) {
    console.log('  Skipping Program.pdf (data/program.json not found yet).');
  } else {
    console.log('  Compiling Program sections...');
    const programJson = readJson('data/program.json');
    const programActs = realActs
      .map((act) => ({ ...act, scenes: act.scenes.filter((s) => programIncludesScene(programJson, act, s)) }))
      .filter((act) => act.scenes.length > 0);
    const { coverRel, backRel } = resolveProgramImages(currentFolder);
    const workDir = path.join(BUILD_DIR, 'program');
    fs.mkdirSync(workDir, { recursive: true });
    const coverFile = 'cover' + path.extname(coverRel);
    const backFile = 'back' + path.extname(backRel);
    fs.copyFileSync(root(coverRel), path.join(workDir, coverFile));
    fs.copyFileSync(root(backRel), path.join(workDir, backFile));
    const qrFiles = await generateQrFiles(workDir, programJson.qrCodes || []);
    const images = { coverFile, backFile, qrFiles };
    const sectionTex = buildProgramSections(programActs, prodMeta, programJson, images);

    // Each section is its own standalone .tex/.pdf (see buildProgramSections'
    // doc comment) — compiled once here and reassembled twice in step 7, in
    // two different orders, via composeProgramPdf.
    const SECTION_FILES = {
      frontCover: { file: 'ProgramFrontCover.tex', label: 'Program: forside' },
      aktoversigt: { file: 'ProgramAktoversigt.tex', label: 'Program: Aktoversigt' },
      medvirkende: { file: 'ProgramMedvirkende.tex', label: 'Program: Medvirkende' },
      ordliste: { file: 'ProgramOrdliste.tex', label: 'Program: Ordliste' },
      qrKoder: { file: 'ProgramQrKoder.tex', label: 'Program: QR-koder' },
      backCover: { file: 'ProgramBackCover.tex', label: 'Program: bagside' },
    };
    const compiled = {};
    for (const [key, { file, label }] of Object.entries(SECTION_FILES)) {
      fs.writeFileSync(path.join(workDir, file), sectionTex[key], 'utf8');
      try {
        compiled[key] = fs.readFileSync(compileTex(workDir, file));
      } catch (err) {
        console.error(`  FAILED: ${label}: ${err.message}`);
        const ctx = { document: 'program', label, texSource: sectionTex[key] };
        if (key === 'aktoversigt') ctx.scenes = sceneList(programActs);
        else if (key === 'medvirkende' || key === 'ordliste') Object.assign(ctx, { programPart: key, programText: programJson[key] });
        else if (key === 'qrKoder') Object.assign(ctx, { programPart: 'qr', qrCodes: programJson.qrCodes || [] });
        errors.push(buildErrorEntry(err, ctx));
      }
    }
    if (Object.keys(compiled).length === Object.keys(SECTION_FILES).length) sectionBytes = compiled;
  }

  if (errors.length) {
    throw new BuildFailed(errors);
  }

  // 5) Manuskript — merge every compiled scene PDF, in act order, with
  // Aktoversigt spliced in right after the title page (per explicit
  // request).
  console.log('  Merging Manuskript...');
  await buildManuskriptPdf(realActs, prodMeta, scenePdfPaths, root(`archive/${currentFolder}/manus.pdf`), {
    aktoversigtPdfPath: aktPdf,
  });
  // Its redacted twin (Aktoversigt has no names).
  const anonymManus = root(`archive/${currentFolder}/anonym/manus.pdf`);
  await buildManuskriptPdf(realActs, prodMeta, anonymPdfPaths, anonymManus, {
    aktoversigtPdfPath: aktPdf,
  });
  anonymWritten.add(anonymManus);
  removeStaleAnonym(currentFolder, anonymWritten);

  // 6) One personalized manuscript per cast.json roster entry, plus the
  // fixed Sangboss manuscript (every song, regardless of cast).
  console.log('  Building individual manuscripts...');
  const writtenManuskripts = await buildActorManuskripts(realActs, prodMeta, scenePdfPaths, castJson.cast, currentFolder);
  const sangbossPath = await buildSangbossManuskript(realActs, prodMeta, scenePdfPaths, currentFolder);
  if (sangbossPath) writtenManuskripts.add(sangbossPath);
  removeStaleManuskripts(currentFolder, writtenManuskripts);

  // 7) Program — assemble the sections compiled in step 4.
  if (sectionBytes) {
    const { PDFDocument } = require('pdf-lib');
    const pageCountOf = async (bytes) => (await PDFDocument.load(bytes)).getPageCount();
    const pageSize = (await PDFDocument.load(sectionBytes.frontCover)).getPages()[0].getSize();
    const pageSizeArr = [pageSize.width, pageSize.height];

    console.log('  Composing Program.pdf...');
    const standardBytes = await composeProgramPdf(pageSizeArr, [
      { bytes: sectionBytes.frontCover },
      { bytes: sectionBytes.aktoversigt },
      { bytes: sectionBytes.medvirkende },
      { bytes: sectionBytes.ordliste },
      { bytes: sectionBytes.qrKoder },
      { bytes: sectionBytes.backCover },
    ]);
    writeBytesToRepo(standardBytes, `archive/${currentFolder}/Program.pdf`);

    // Booklet source: same six sections, reordered per buildProgramSections'
    // doc comment (front cover, Aktoversigt, Ordliste, Medvirkende, a blank
    // run, QR-koder, back cover), padded here to a multiple of 4 pages so
    // imposeBooklet's own padding below is a no-op.
    const counts = {};
    for (const key of Object.keys(sectionBytes)) counts[key] = await pageCountOf(sectionBytes[key]);
    const bookletContentPages = counts.frontCover + counts.aktoversigt + counts.ordliste
      + counts.medvirkende + counts.qrKoder + counts.backCover;
    const bookletTotalPages = Math.max(4, Math.ceil(bookletContentPages / 4) * 4);
    const blankPad = bookletTotalPages - bookletContentPages;
    const bookletSourceBytes = await composeProgramPdf(pageSizeArr, [
      { bytes: sectionBytes.frontCover },
      { bytes: sectionBytes.aktoversigt },
      { bytes: sectionBytes.ordliste },
      { bytes: sectionBytes.medvirkende },
      ...Array.from({ length: blankPad }, () => ({ blank: true })),
      { bytes: sectionBytes.qrKoder },
      { bytes: sectionBytes.backCover },
    ]);

    // Two imposed layouts, same booklet source — one per duplex-printing
    // convention (see imposeBooklet's own doc comment above). js/manus.js's
    // Program quick-link picker lets a boss choose between all three
    // (Standard/ProgramHaefte/ProgramHaefteHorisontal).
    console.log('  Imposing ProgramHaefte (vertikal flip)...');
    const bookletVertical = await imposeBooklet(bookletSourceBytes, 'vertical');
    writeBytesToRepo(bookletVertical, `archive/${currentFolder}/ProgramHaefte.pdf`);

    console.log('  Imposing ProgramHaefte (horisontal flip)...');
    const bookletHorizontal = await imposeBooklet(bookletSourceBytes, 'horizontal');
    writeBytesToRepo(bookletHorizontal, `archive/${currentFolder}/ProgramHaefteHorisontal.pdf`);
  }

  console.log(
    `Done. Wrote Aktoversigt.pdf / Rolleoversigt.pdf / manus.pdf plus ${castJson.cast.length} ` +
    `individual manuscripts (+ Sangboss) to archive/${currentFolder}/`
  );
}

// Thrown by main() once every compile has run and at least one failed.
class BuildFailed extends Error {
  constructor(errors) {
    super(`${errors.length} document(s) failed to compile`);
    this.errors = errors;
  }
}

if (require.main === module) {
  const startedAt = Date.now();
  writeStatus({ state: 'running', startedAt });
  main().then(() => {
    writeStatus({ state: 'done', startedAt, finishedAt: Date.now() });
  }).catch((err) => {
    const errors = err instanceof BuildFailed
      ? err.errors
      : [buildErrorEntry(err, { document: 'general', label: 'PDF-generering' })];
    writeStatus({ state: 'failed', startedAt, finishedAt: Date.now(), errors });
    console.error(err.message || err);
    process.exit(1);
  });
}

module.exports = {
  root, readJson, compileTex, stripMarkers, buildProdMeta, backfillTexMeta, sceneUid, programIncludesScene,
  texEscape, slugify, classifyOrKeep, castRoleLabels, sceneCastLabels, hasScript, isMediaScene, deriveSourcePdfPath,
  deriveSourceTexPath,
  extractTexMelody, extractTexAuthor,
  buildSceneTex, buildAktoversigtTex, buildRolleoversigtTex, buildManuskriptPdf, buildActorManuskripts,
  buildSangbossManuskript, removeStaleManuskripts,
  resolveProgramImages, generateQrFiles, buildProgramSections, composeProgramPdf, imposeBooklet,
};
